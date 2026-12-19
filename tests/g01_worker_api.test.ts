/**
 * CABMS G01 Worker API End-to-End Integration Tests
 *
 * Verifies:
 * - RFC 9457 Problem Details formatting
 * - Authentication & server-side membership / role checks
 * - Strict exact-version strong ETag and If-Match validation (428, 412, rejection of weak/wildcard)
 * - Field allowlist validation (422)
 * - Super-admin-only restriction for legal details
 * - Redacted audit persistence and zero secret leakage
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createWorker } from '../backend/index.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from './support/g01SyntheticFixtures.ts';
import { createLocalD1Database, D1Database, LocalD1Database } from '../backend/db/d1.ts';
import { runLocalMigrations } from '../backend/db/migrate.ts';
import { getAuditEvents } from '../backend/modules/settings/settingsRepo.ts';
import { Env } from '../backend/types.ts';

function base64UrlEncode(bytes: Uint8Array | string): string {
  const binary = typeof bytes === 'string'
    ? Buffer.from(bytes, 'utf8').toString('base64')
    : Buffer.from(bytes).toString('base64');
  return binary.replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function createSignedToken(
  payload: Record<string, unknown>,
  privateKey: CryptoKey,
  kid = 'test-kid'
): Promise<string> {
  const header = { alg: 'RS256', kid, typ: 'JWT' };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify({ firebase: { sign_in_provider: 'google.com' }, ...payload }));
  const data = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, data);
  const encodedSignature = base64UrlEncode(new Uint8Array(signature));
  return `${encodedHeader}.${encodedPayload}.${encodedSignature}`;
}

describe('G01 Worker API Endpoints', () => {
  let fixture: Awaited<ReturnType<typeof createFirebaseFixture>>;
  let worker: ReturnType<typeof createWorker>;
  let db!: D1Database;
  let env!: Env;

  let superAdminAuth: string;
  let ownerAdminAuth: string;
  let officeStaffAuth: string;
  let technicianAuth: string;
  afterEach(() => mock.restoreAll());

  beforeEach(async () => {
    db = createLocalD1Database(':memory:');
    await runLocalMigrations(db, { disposableTest: true });
    await installG01TestAuthFixtures(db);
    fixture = await createFirebaseFixture();
    worker = createWorker(createAuthenticationService(fixture.transport));
    env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
    superAdminAuth = `Bearer ${await fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email)}`;
    ownerAdminAuth = `Bearer ${await fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email)}`;
    officeStaffAuth = `Bearer ${await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email)}`;
    technicianAuth = `Bearer ${await fixture.token(G01_TEST_AUTH.technician.uid, G01_TEST_AUTH.technician.email)}`;
  });

  it('GET /api/v1/auth/me: rejects unauthenticated requests with 401 Problem Details', async () => {
    const req = new Request('http://localhost/api/v1/auth/me', { method: 'GET' });
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 401);
    assert.equal(res.headers.get('Content-Type'), 'application/problem+json');

    const prob = await res.json();
    assert.equal(prob.code, 'AUTHENTICATION_REQUIRED');
    assert.equal(prob.status, 401);
    assert.ok(prob.request_id);
  });

  it('GET /api/v1/auth/me: returns user profile and memberships for authenticated staff', async () => {
    const req = new Request('http://localhost/api/v1/auth/me', {
      method: 'GET',
      headers: { Authorization: superAdminAuth },
    });
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store', 'non-versioned API responses retain the default cache policy');
    const body = await res.json();
    assert.equal(body.user.email, G01_TEST_AUTH.superAdmin.email);
    assert.equal(body.memberships.length, 3);
  });

  it('GET /api/v1/workspaces/:workspaceId/settings: returns settings and strong ETag', async () => {
    const req = new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method: 'GET',
      headers: { Authorization: ownerAdminAuth },
    });
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('ETag'), '"1"');
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store, no-transform');

    const body = await res.json();
    assert.equal(body.trading_name, 'Solarcell');
    assert.equal(body.version, 1);
  });

  it('GET /api/v1/workspaces/:workspaceId/settings: blocks access if user has no membership', async () => {
    // Dedicated test owner is only a member of solarcell, not cctv
    const req = new Request('http://localhost/api/v1/workspaces/cctv/settings', {
      method: 'GET',
      headers: { Authorization: ownerAdminAuth },
    });
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 403);
    const prob = await res.json();
    assert.equal(prob.code, 'ACCESS_DENIED');
  });

  it('PATCH /api/v1/workspaces/:workspaceId/settings: enforces 428 PRECONDITION_REQUIRED when If-Match is missing', async () => {
    const req = new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method: 'PATCH',
      headers: {
        Authorization: ownerAdminAuth,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ trading_name: 'Solarcell Updated' }),
    });
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 428);
    const prob = await res.json();
    assert.equal(prob.code, 'PRECONDITION_REQUIRED');
  });

  it('PATCH /api/v1/workspaces/:workspaceId/settings: rejects wildcard and weak If-Match', async () => {
    // Test wildcard
    const wildcardReq = new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method: 'PATCH',
      headers: {
        Authorization: ownerAdminAuth,
        'Content-Type': 'application/json',
        'If-Match': '*',
      },
      body: JSON.stringify({ trading_name: 'Wildcard Hack' }),
    });
    const wildcardRes = await worker.fetch(wildcardReq, env);
    assert.equal(wildcardRes.status, 422);
    const probWild = await wildcardRes.json();
    assert.equal(probWild.code, 'VALIDATION_FAILED');

    // Test weak ETag
    const weakReq = new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method: 'PATCH',
      headers: {
        Authorization: ownerAdminAuth,
        'Content-Type': 'application/json',
        'If-Match': 'W/"1"',
      },
      body: JSON.stringify({ trading_name: 'Weak Hack' }),
    });
    const weakRes = await worker.fetch(weakReq, env);
    assert.equal(weakRes.status, 422);
  });

  it('PATCH /api/v1/workspaces/:workspaceId/settings: rejects unknown/unallowlisted fields with 422', async () => {
    const req = new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method: 'PATCH',
      headers: {
        Authorization: ownerAdminAuth,
        'Content-Type': 'application/json',
        'If-Match': '"1"',
      },
      body: JSON.stringify({
        trading_name: 'Solarcell Good',
        primary_color: '#000000', // Read-only / forbidden field in G01
      }),
    });
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 422);
    const prob = await res.json();
    assert.equal(prob.code, 'VALIDATION_FAILED');
    assert.equal(prob.errors?.[0]?.pointer, '/primary_color');
  });

  it('PATCH /api/v1/workspaces/:workspaceId/settings: denies non-admin roles (technician) with 403', async () => {
    const req = new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method: 'PATCH',
      headers: {
        Authorization: technicianAuth,
        'Content-Type': 'application/json',
        'If-Match': '"1"',
      },
      body: JSON.stringify({ trading_name: 'Technician Breach' }),
    });
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 403);
    const prob = await res.json();
    assert.equal(prob.code, 'ACCESS_DENIED');
  });

  it('PATCH /api/v1/workspaces/:workspaceId/settings: returns 412 when If-Match version is stale', async () => {
    const req = new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method: 'PATCH',
      headers: {
        Authorization: ownerAdminAuth,
        'Content-Type': 'application/json',
        'If-Match': '"99"', // Stale
      },
      body: JSON.stringify({ trading_name: 'Stale Version Update' }),
    });
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 412);
    const prob = await res.json();
    assert.equal(prob.code, 'PRECONDITION_FAILED');
  });

  it('explicit workspace technician profile opts in one existing Super Admin without changing role and permits audited default selection', async () => {
    const target = G01_TEST_AUTH.superAdminSecond.userId;
    const listUrl = 'http://localhost/api/v1/workspaces/solarcell/user-management';
    const before = await worker.fetch(new Request(listUrl, { headers: { Authorization: superAdminAuth } }), env);
    assert.equal(before.status, 200);
    const beforeMembers = (await before.json() as {members:Array<Record<string,unknown>>}).members;
    const targetBefore = beforeMembers.find(member => member.user_id === target)!;
    assert.equal(targetBefore.role, 'super_admin');
    assert.equal(targetBefore.technician_eligible, 0, 'Super Admin role alone does not confer technician eligibility');

    const unprofiledDefault = await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method:'PATCH',headers:{Authorization:superAdminAuth,'Content-Type':'application/json','If-Match':'"1"'},
      body:JSON.stringify({default_technician_user_id:target}),
    }), env);
    assert.equal(unprofiledDefault.status,422,'an unprofiled Super Admin is not a technician by role alone');
    assert.equal((await db.prepare('SELECT default_technician_user_id FROM workspace_settings WHERE workspace_id=?').bind('solarcell').first<{default_technician_user_id:string|null}>())?.default_technician_user_id,null);

    const ownerProfileAttempt = await worker.fetch(new Request(`http://localhost/api/v1/workspaces/solarcell/user-management/technician-profiles/${target}`, {
      method:'POST',headers:{Authorization:ownerAdminAuth,'Content-Type':'application/json'},
      body:JSON.stringify({operation:'CREATE',expected_version:0,display_name:'Not Authorized'}),
    }), env);
    assert.equal(ownerProfileAttempt.status,403,'only a Super Admin may grant the explicit profile');

    const profile = await worker.fetch(new Request(`http://localhost/api/v1/workspaces/solarcell/user-management/technician-profiles/${target}`, {
      method:'POST',headers:{Authorization:superAdminAuth,'Content-Type':'application/json'},
      body:JSON.stringify({operation:'CREATE',expected_version:0,display_name:'Mark Thompson'}),
    }), env);
    assert.equal(profile.status, 200);
    assert.deepEqual(await profile.json(), {
      user_id:target,workspace_id:'solarcell',display_name:'Mark Thompson',active:true,version:1,
      event_id:(await db.prepare('SELECT event_id FROM workspace_technician_profile_events WHERE user_id=?').bind(target).first<{event_id:string}>())?.event_id,
    });
    const stored = await db.prepare(`SELECT u.display_name,wm.role FROM users u JOIN workspace_memberships wm ON wm.user_id=u.id
      WHERE u.id=? AND wm.workspace_id='solarcell'`).bind(target).first<{display_name:string;role:string}>();
    assert.equal(stored?.role,'super_admin');
    assert.equal(stored?.display_name,G01_TEST_AUTH.superAdminSecond.name, 'profile label is local; global name is untouched');

    const patch = await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method:'PATCH',headers:{Authorization:superAdminAuth,'Content-Type':'application/json','If-Match':'"1"'},
      body:JSON.stringify({default_technician_user_id:target}),
    }), env);
    assert.equal(patch.status,200);
    assert.equal(patch.headers.get('ETag'),'"2"');
    assert.equal((await patch.json() as Record<string,unknown>).default_technician_user_id,target);
    const audit = await getAuditEvents(db,'solarcell','workspace_settings');
    assert.equal(JSON.parse(audit[0].new_values).default_technician_user_id,target);
    const after = await worker.fetch(new Request(listUrl,{headers:{Authorization:superAdminAuth}}),env);
    const afterMembers=(await after.json() as {members:Array<Record<string,unknown>>}).members;
    assert.equal(afterMembers.find(member=>member.user_id===target)?.technician_eligible,1);
    const profileRequest = (body: Record<string, unknown>) => worker.fetch(new Request(
      `http://localhost/api/v1/workspaces/solarcell/user-management/technician-profiles/${target}`, {
        method:'POST',headers:{Authorization:superAdminAuth,'Content-Type':'application/json'},body:JSON.stringify(body),
      }), env);
    const stale = await profileRequest({operation:'UPDATE',expected_version:0,display_name:'Stale'});
    assert.equal(stale.status,409);
    assert.equal((await stale.json() as {code:string}).code,'TECHNICIAN_PROFILE_VERSION_CONFLICT');
    const updated = await profileRequest({operation:'UPDATE',expected_version:1,display_name:'Updated Label'});
    assert.equal(updated.status,200);
    assert.equal((await updated.json() as {version:number}).version,2);
    const protectedRevoke = await profileRequest({operation:'REVOKE',expected_version:2});
    assert.equal(protectedRevoke.status,409);
    assert.equal((await protectedRevoke.json() as {code:string}).code,'CLEAR_DEFAULT_BEFORE_REVOKE');
    const clear = await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method:'PATCH',headers:{Authorization:superAdminAuth,'Content-Type':'application/json','If-Match':'"2"'},
      body:JSON.stringify({default_technician_user_id:null}),
    }), env);
    assert.equal(clear.status,200);
    const revoked = await profileRequest({operation:'REVOKE',expected_version:2});
    assert.equal(revoked.status,200);
    assert.equal((await revoked.json() as {active:boolean}).active,false);
    const rejectedDefault = await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method:'PATCH',headers:{Authorization:superAdminAuth,'Content-Type':'application/json','If-Match':'"3"'},
      body:JSON.stringify({default_technician_user_id:target}),
    }), env);
    assert.equal(rejectedDefault.status,422);

  });

  it('serializes concurrent default selection against profile revocation and keeps audit consistent', async () => {
    const target = G01_TEST_AUTH.superAdminSecond.userId;
    const profile = await worker.fetch(new Request(`http://localhost/api/v1/workspaces/solarcell/user-management/technician-profiles/${target}`, {
      method:'POST',headers:{Authorization:superAdminAuth,'Content-Type':'application/json'},
      body:JSON.stringify({operation:'CREATE',expected_version:0,display_name:'Race Target'}),
    }), env);
    assert.equal(profile.status,200);

    let staleCheckReached!: () => void;
    const staleCheck = new Promise<void>(resolve => { staleCheckReached = resolve; });
    let resumeRevoke!: () => void;
    const revokeMayContinue = new Promise<void>(resolve => { resumeRevoke = resolve; });
    let intercepted = false;
    const wrap = (statement: ReturnType<D1Database['prepare']>): ReturnType<D1Database['prepare']> => ({
      query:statement.query,
      get params() { return statement.params; },
      bind(...values: unknown[]) { return wrap(statement.bind(...values) as ReturnType<D1Database['prepare']>); },
      async first<T>(colName?: string): Promise<T | null> {
        const result = await statement.first<T>(colName);
        if (!intercepted && /SELECT default_technician_user_id FROM workspace_settings/.test(statement.query)) {
          intercepted = true;
          staleCheckReached();
          await revokeMayContinue;
        }
        return result;
      },
      run<T>() { return statement.run<T>(); },
      all<T>() { return statement.all<T>(); },
      raw<T>() { return statement.raw<T>(); },
    });
    const originalDb = env.DB;
    env.DB = {
      prepare(query: string) { return wrap(originalDb.prepare(query)); },
      batch(statements) { return originalDb.batch(statements); },
      dump() { return originalDb.dump(); },
      exec(query) { return originalDb.exec(query); },
    };
    const revokePromise = worker.fetch(new Request(`http://localhost/api/v1/workspaces/solarcell/user-management/technician-profiles/${target}`, {
      method:'POST',headers:{Authorization:superAdminAuth,'Content-Type':'application/json'},
      body:JSON.stringify({operation:'REVOKE',expected_version:1}),
    }), env);
    try {
      await staleCheck;
      const selection = await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
        method:'PATCH',headers:{Authorization:superAdminAuth,'Content-Type':'application/json','If-Match':'"1"'},
        body:JSON.stringify({default_technician_user_id:target}),
      }), env);
      assert.equal(selection.status,200,'default selection commits after revoke read its old default state');
    } finally {
      resumeRevoke();
    }
    const revoked = await revokePromise;
    env.DB = originalDb;
    assert.equal(revoked.status,409,'the conditional profile mutation must reject the newly-selected default');
    const state = await db.prepare(`SELECT s.default_technician_user_id,p.active,p.version,
        (SELECT count(*) FROM workspace_technician_profile_events e WHERE e.workspace_id=s.workspace_id AND e.user_id=?) AS profile_events
      FROM workspace_settings s JOIN workspace_technician_profiles p ON p.workspace_id=s.workspace_id
      WHERE s.workspace_id='solarcell' AND p.user_id=?`).bind(target,target)
      .first<{default_technician_user_id:string|null;active:number;version:number;profile_events:number}>();
    assert.equal(state?.default_technician_user_id,target);
    assert.equal(state?.active,1,'a selected default cannot end in a revoked profile state');
    assert.equal(state?.version,1);
    assert.equal(state?.profile_events,1,'the rejected revoke emits no audit event');
    const settingsAudit = await getAuditEvents(db,'solarcell','workspace_settings');
    assert.equal(settingsAudit.length,1,'the successful default selection has exactly one settings audit');
  });

  it('rechecks profile eligibility atomically when revocation wins after the settings precheck', async () => {
    const target = G01_TEST_AUTH.superAdminSecond.userId;
    const profile = await worker.fetch(new Request(`http://localhost/api/v1/workspaces/solarcell/user-management/technician-profiles/${target}`, {
      method:'POST',headers:{Authorization:superAdminAuth,'Content-Type':'application/json'},
      body:JSON.stringify({operation:'CREATE',expected_version:0,display_name:'Race Target'}),
    }), env);
    assert.equal(profile.status,200);

    let eligibilityRead!: () => void;
    const eligibilityWasRead = new Promise<void>(resolve => { eligibilityRead = resolve; });
    let resumeSelection!: () => void;
    const selectionMayContinue = new Promise<void>(resolve => { resumeSelection = resolve; });
    let intercepted = false;
    const wrap = (statement: ReturnType<D1Database['prepare']>): ReturnType<D1Database['prepare']> => ({
      query:statement.query,
      get params() { return statement.params; },
      bind(...values: unknown[]) { return wrap(statement.bind(...values) as ReturnType<D1Database['prepare']>); },
      async first<T>(colName?: string): Promise<T | null> {
        const result = await statement.first<T>(colName);
        if (!intercepted && /SELECT 1 AS eligible/.test(statement.query)) {
          intercepted = true;
          eligibilityRead();
          await selectionMayContinue;
        }
        return result;
      },
      run<T>() { return statement.run<T>(); },
      all<T>() { return statement.all<T>(); },
      raw<T>() { return statement.raw<T>(); },
    });
    const originalDb = env.DB;
    env.DB = {
      prepare(query: string) { return wrap(originalDb.prepare(query)); },
      batch(statements) { return originalDb.batch(statements); },
      dump() { return originalDb.dump(); },
      exec(query) { return originalDb.exec(query); },
    };
    const selectionPromise = worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method:'PATCH',headers:{Authorization:superAdminAuth,'Content-Type':'application/json','If-Match':'"1"'},
      body:JSON.stringify({default_technician_user_id:target}),
    }), env);
    try {
      await eligibilityWasRead;
      const revoked = await worker.fetch(new Request(`http://localhost/api/v1/workspaces/solarcell/user-management/technician-profiles/${target}`, {
        method:'POST',headers:{Authorization:superAdminAuth,'Content-Type':'application/json'},
        body:JSON.stringify({operation:'REVOKE',expected_version:1}),
      }), env);
      assert.equal(revoked.status,200,'revocation commits after settings read stale eligibility');
    } finally {
      resumeSelection();
    }
    const selection = await selectionPromise;
    env.DB = originalDb;
    assert.equal(selection.status,412,'the conditional settings UPDATE must reject a profile revoked after precheck');
    const state = await db.prepare(`SELECT s.default_technician_user_id,p.active,p.version,
        (SELECT count(*) FROM workspace_technician_profile_events e WHERE e.workspace_id=s.workspace_id AND e.user_id=?) AS profile_events
      FROM workspace_settings s JOIN workspace_technician_profiles p ON p.workspace_id=s.workspace_id
      WHERE s.workspace_id='solarcell' AND p.user_id=?`).bind(target,target)
      .first<{default_technician_user_id:string|null;active:number;version:number;profile_events:number}>();
    assert.equal(state?.default_technician_user_id,null);
    assert.equal(state?.active,0);
    assert.equal(state?.version,2);
    assert.equal(state?.profile_events,2,'create and successful revoke each have one audit event');
    assert.equal((await getAuditEvents(db,'solarcell','workspace_settings')).length,0,
      'the rejected settings mutation does not emit an audit event');
  });

  it('PATCH /api/v1/workspaces/:workspaceId/settings: successful update returns new ETag and persists audit', async () => {
    const req = new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method: 'PATCH',
      headers: {
        Authorization: ownerAdminAuth,
        'Content-Type': 'application/json',
        'If-Match': '"1"',
      },
      body: JSON.stringify({
        trading_name: 'Solarcell Commercial HQ',
        contact_phone: '(07) 5500 8888',
      }),
    });
    const res = await worker.fetch(req, env);

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('ETag'), '"2"');
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store, no-transform');

    const body = await res.json();
    assert.equal(body.version, 2);
    assert.equal(body.trading_name, 'Solarcell Commercial HQ');

    // Audit check
    const auditEvents = await getAuditEvents(db, 'solarcell', 'workspace_settings');
    assert.equal(auditEvents.length, 1);
    assert.equal(auditEvents[0].new_version, 2);
  });

  it('GET /api/v1/workspaces/:workspaceId/legal-details: strictly restricted to Super Admin (Owner Admin, Office Staff, Technician, Nonmember rejected 403)', async () => {
    // 1. Owner Admin rejected (403)
    const ownerRes = await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/legal-details', {
      headers: { Authorization: ownerAdminAuth },
    }), env);
    assert.equal(ownerRes.status, 403);
    assert.match(((await ownerRes.json()) as { detail: string }).detail, /Super Admin/i);

    // 2. Office Staff rejected (403)
    const staffRes = await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/legal-details', {
      headers: { Authorization: officeStaffAuth },
    }), env);
    assert.equal(staffRes.status, 403);
    assert.match(((await staffRes.json()) as { detail: string }).detail, /Super Admin/i);

    // 3. Technician rejected (403)
    const techRes = await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/legal-details', {
      headers: { Authorization: technicianAuth },
    }), env);
    assert.equal(techRes.status, 403);
    assert.match(((await techRes.json()) as { detail: string }).detail, /Super Admin/i);

    // 4. Nonmember rejected (403)
    await db.prepare("INSERT INTO users (id, email, display_name, created_at, updated_at) VALUES ('usr_nonmember', 'nonmember@cabms.example.invalid', 'Non Member', datetime('now'), datetime('now'))").run();
    await db.prepare("INSERT INTO user_identity_mappings (id, user_id, provider_id, provider_subject_id, created_at, firebase_project_id) VALUES ('map_nonmember', 'usr_nonmember', 'firebase', 'firebase_uid_nonmember', datetime('now'),'cabms-test')").run();
    const nonMemberToken = `Bearer ${await fixture.token('firebase_uid_nonmember', 'nonmember@cabms.example.invalid')}`;
    const nonMemberRes = await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/legal-details', {
      headers: { Authorization: nonMemberToken },
    }), env);
    assert.equal(nonMemberRes.status, 403);
    assert.match(((await nonMemberRes.json()) as { detail: string }).detail, /access to this workspace/i);

    // 5. Super Admin succeeds (200)
    const saRes = await worker.fetch(new Request('http://localhost/api/v1/workspaces/solarcell/legal-details', {
      headers: { Authorization: superAdminAuth },
    }), env);
    assert.equal(saRes.status, 200);
    assert.equal(saRes.headers.get('ETag'), '"1"');
    assert.equal(saRes.headers.get('Cache-Control'), 'private, no-store, no-transform');
    const saBody = (await saRes.json()) as { workspace_id: string; legal_issuer_name: string; version: number };
    assert.equal(saBody.workspace_id, 'solarcell');
    assert.equal(saBody.version, 1);
  });

  it('PATCH /api/v1/workspaces/:workspaceId/legal-details: strictly restricted to Super Admin (Owner Admin rejected 403)', async () => {
    // Owner Admin attempt
    const ownerReq = new Request('http://localhost/api/v1/workspaces/solarcell/legal-details', {
      method: 'PATCH',
      headers: {
        Authorization: ownerAdminAuth,
        'Content-Type': 'application/json',
        'If-Match': '"1"',
      },
      body: JSON.stringify({ legal_issuer_name: 'Malicious Legal Rewrite' }),
    });
    const ownerRes = await worker.fetch(ownerReq, env);

    assert.equal(ownerRes.status, 403);
    const prob = await ownerRes.json();
    assert.equal(prob.code, 'ACCESS_DENIED');

    // Super Admin attempt succeeds
    const saReq = new Request('http://localhost/api/v1/workspaces/solarcell/legal-details', {
      method: 'PATCH',
      headers: {
        Authorization: superAdminAuth,
        'Content-Type': 'application/json',
        'If-Match': '"1"',
      },
      body: JSON.stringify({
        legal_issuer_name: 'Solarcell Technologies Pty Ltd (Authorized)',
        abn: '12 345 678 999',
      }),
    });
    const saRes = await worker.fetch(saReq, env);

    assert.equal(saRes.status, 200);
    assert.equal(saRes.headers.get('ETag'), '"2"');
    assert.equal(saRes.headers.get('Cache-Control'), 'private, no-store, no-transform');
    const saBody = await saRes.json();
    assert.equal(saBody.version, 2);
    assert.equal(saBody.legal_issuer_name, 'Solarcell Technologies Pty Ltd (Authorized)');

    // Audit verification: sensitive ABN is redacted!
    const auditEvents = await getAuditEvents(db, 'solarcell', 'legal_issuer');
    assert.equal(auditEvents.length, 1);
    const newVals = JSON.parse(auditEvents[0].new_values);
    assert.equal(newVals.abn, '[REDACTED]');
    assert.doesNotMatch(auditEvents[0].new_values, /12 345 678 999/);
  });

  it('Authentication: fails closed when synthetic test tokens are disabled', async () => {
    const strictEnv: Env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', ...{ ALLOW_SYNTHETIC_TEST_TOKENS: true, JWKS_CACHE_OVERRIDE: {} } };
    const req = new Request('http://localhost/api/v1/auth/me', {
      headers: { Authorization: 'Bearer test-token:firebase_uid_super_admin' },
    });
    const res = await worker.fetch(req, strictEnv);
    assert.equal(res.status, 401);
  });

  it('Authentication: verifies real Firebase ID token signature with RS256 against JWKS', async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    );
    const jwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey & { kid?: string };
    jwk.kid = 'test-key-1';
    fixture.installKey('test-key-1', jwk);

    const projectId = 'cabms-test';
    const now = Math.floor(Date.now() / 1000);
    const validPayload = {
      iss: `https://securetoken.google.com/${projectId}`,
      aud: projectId,
      sub: G01_TEST_AUTH.superAdmin.uid,
      user_id: G01_TEST_AUTH.superAdmin.uid,
      auth_time: now - 10,
      iat: now - 10,
      exp: now + 3600,
      email: G01_TEST_AUTH.superAdmin.email,
      email_verified: true,
    };

    const token = await createSignedToken(validPayload, keyPair.privateKey, 'test-key-1');
    const cryptoEnv: Env = {
      DB: db,
      ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: projectId,
    };

    // Valid token succeeds
    const req = new Request('http://localhost/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const res = await worker.fetch(req, cryptoEnv);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.user.email, G01_TEST_AUTH.superAdmin.email);

    // Forged signature fails (tampered token)
    const tamperedToken = token.slice(0, -6) + 'xxxxxx';
    const reqForged = new Request('http://localhost/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${tamperedToken}` },
    });
    const resForged = await worker.fetch(reqForged, cryptoEnv);
    assert.equal(resForged.status, 401);

    // Expired token fails
    const expiredPayload = { ...validPayload, exp: now - 100, iat: now - 500, auth_time: now - 500 };
    const expiredToken = await createSignedToken(expiredPayload, keyPair.privateKey, 'test-key-1');
    const reqExpired = new Request('http://localhost/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    const resExpired = await worker.fetch(reqExpired, cryptoEnv);
    assert.equal(resExpired.status, 401);

    // Wrong audience / project ID fails
    const wrongAudPayload = { ...validPayload, aud: 'wrong-project' };
    const wrongAudToken = await createSignedToken(wrongAudPayload, keyPair.privateKey, 'test-key-1');
    const reqWrongAud = new Request('http://localhost/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${wrongAudToken}` },
    });
    const resWrongAud = await worker.fetch(reqWrongAud, cryptoEnv);
    assert.equal(resWrongAud.status, 401);

    // Wrong issuer fails
    const wrongIssPayload = { ...validPayload, iss: 'https://attacker.example.invalid' };
    const wrongIssToken = await createSignedToken(wrongIssPayload, keyPair.privateKey, 'test-key-1');
    const reqWrongIss = new Request('http://localhost/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${wrongIssToken}` },
    });
    const resWrongIss = await worker.fetch(reqWrongIss, cryptoEnv);
    assert.equal(resWrongIss.status, 401);

    // Missing FIREBASE_PROJECT_ID in env fails closed
    const noProjEnv: Env = { DB: db };
    const reqNoProj = new Request('http://localhost/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const resNoProj = await worker.fetch(reqNoProj, noProjEnv);
    assert.equal(resNoProj.status, 401);
  });

  it('Authentication: refuses account linking when email_verified is false', async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    );
    const jwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey & { kid?: string };
    jwk.kid = 'test-key-2';
    fixture.installKey('test-key-2', jwk);

    const projectId = 'cabms-real-project';
    const now = Math.floor(Date.now() / 1000);
    // Unmapped UID matches an active staff email; email_verified=false alone must deny linking.
    const unverifiedPayload = {
      iss: `https://securetoken.google.com/${projectId}`,
      aud: projectId,
      sub: 'new_unverified_firebase_uid',
      user_id: 'new_unverified_firebase_uid',
      auth_time: now - 10,
      iat: now - 10,
      exp: now + 3600,
      email: G01_TEST_AUTH.officeStaff.email,
      email_verified: false, // Refuses linking!
    };

    const token = await createSignedToken(unverifiedPayload, keyPair.privateKey, 'test-key-2');
    const cryptoEnv: Env = {
      DB: db,
      ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: projectId,
    };

    const req = new Request('http://localhost/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const res = await worker.fetch(req, cryptoEnv);
    assert.equal(res.status, 401);
  });

  it('Authentication: unmapped UID matching an existing verified email cannot acquire that user or memberships', async () => {
    const token = await fixture.token('new_uid_matching_staff_email', G01_TEST_AUTH.officeStaff.email);
    const response = await worker.fetch(new Request('http://localhost/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    }), env);

    assert.equal(response.status, 401);
    assert.equal(await db.prepare(`SELECT count(*) AS n FROM user_identity_mappings
      WHERE provider_id='firebase' AND provider_subject_id='new_uid_matching_staff_email'`).first('n'), 0);
    assert.equal(await db.prepare(`SELECT count(*) AS n FROM workspace_memberships wm
      JOIN users u ON u.id=wm.user_id WHERE lower(u.email)=lower(?)`).bind(G01_TEST_AUTH.officeStaff.email).first('n'), 1);
  });

  it('PATCH /api/v1/workspaces/:workspaceId/settings: rejects non-object JSON bodies (null, array, primitive) with 422', async () => {
    const nonObjectBodies = [
      { label: 'null', body: 'null' },
      { label: 'array', body: '[1, 2, 3]' },
      { label: 'string', body: '"string literal"' },
      { label: 'number', body: '12345' },
      { label: 'boolean', body: 'true' },
    ];

    for (const testCase of nonObjectBodies) {
      const req = new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
        method: 'PATCH',
        headers: {
          Authorization: ownerAdminAuth,
          'Content-Type': 'application/json',
          'If-Match': '"1"',
        },
        body: testCase.body,
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 422, `Expected 422 for non-object body: ${testCase.label}`);
      const prob = await res.json();
      assert.equal(prob.code, 'VALIDATION_FAILED');
      assert.equal(prob.errors?.[0]?.code, 'INVALID_TYPE');
    }
  });

  it('Fault injection: X-Force-Audit-Failure header is ignored when ALLOW_FAULT_INJECTION is not set', async () => {
    // env has ALLOW_SYNTHETIC_TEST_TOKENS: true, but NOT ALLOW_FAULT_INJECTION
    const req = new Request('http://localhost/api/v1/workspaces/solarcell/settings', {
      method: 'PATCH',
      headers: {
        Authorization: ownerAdminAuth,
        'Content-Type': 'application/json',
        'If-Match': '"1"',
        'X-Force-Audit-Failure': '1', // Attempt external fault injection
      },
      body: JSON.stringify({ trading_name: 'Solarcell No Fault' }),
    });
    const res = await worker.fetch(req, env);
    // Because ALLOW_FAULT_INJECTION is false, header is ignored and patch succeeds normally!
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.trading_name, 'Solarcell No Fault');
  });

  it('g01Client: handles 200 responses with non-JSON bodies by returning INVALID_RESPONSE Problem Details', async () => {
    const { apiGetCurrentUser, setApiFetchHandler, resetApiFetchHandler } = await import('../src/services/g01Client.ts');
    setApiFetchHandler(async () => {
      return new Response('<html><body>Login Page</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html', 'X-Request-Id': 'req_html_200' },
      });
    });

    try {
      const resp = await apiGetCurrentUser('dummy-token');
      assert.equal(resp.ok, false);
      assert.equal(resp.status, 200);
      assert.ok(resp.problem);
      assert.equal(resp.problem.code, 'INVALID_RESPONSE');
      assert.equal(resp.problem.request_id, 'req_html_200');
    } finally {
      resetApiFetchHandler();
    }
  });

  it('Authentication: legacy one-admin bootstrap is closed after pair-based migration', async (t) => {
    const operatorDb = createLocalD1Database() as LocalD1Database;
    t.after(() => operatorDb.getSqliteHandle().close());
    await runLocalMigrations(operatorDb, { disposableTest: true });
    await operatorDb.prepare("INSERT INTO users(id,email,display_name,created_at,updated_at) VALUES('legacy_operator','legacy@example.invalid','Legacy',datetime('now'),datetime('now'))").run();
    await assert.rejects(operatorDb.prepare("INSERT INTO g01_protected_super_admin(singleton,user_id,provider_id,provider_subject_id,assigned_at,assigned_by) VALUES(1,'legacy_operator','firebase','legacy_uid',datetime('now'),'fixture')").run(), /LEGACY_SINGLETON_BOOTSTRAP_DISABLED/);
    assert.equal((await operatorDb.prepare('SELECT count(*) AS n FROM g01_protected_firebase_admins').first<{n:number}>())?.n,0);
    assert.equal((await operatorDb.prepare('SELECT count(*) AS n FROM g01_protected_super_admin').first<{n:number}>())?.n,0);
  });

  it('Firebase client: development/demo use cabms-dev and production remains cabms-prod', async () => {
    const { app, auth, googleAuthProvider, firebaseConfig, firebaseProjectMetadata, firebaseConfigForMode, firebaseProjectMetadataForMode } = await import('../src/services/firebase.ts');
    assert.equal(app.name, '[DEFAULT]');
    assert.equal(auth.app.name, '[DEFAULT]');
    assert.equal(googleAuthProvider.providerId, 'google.com');
    assert.equal(firebaseConfigForMode('development').projectId, 'cabms-dev');
    assert.equal(firebaseConfigForMode('demo').projectId, 'cabms-dev');
    assert.equal(firebaseConfigForMode('production').projectId, 'cabms-prod');
    assert.equal(firebaseProjectMetadataForMode('development').projectId, 'cabms-dev');
    assert.equal(firebaseProjectMetadataForMode('demo').projectId, 'cabms-dev');
    assert.equal(firebaseProjectMetadataForMode('production').projectId, 'cabms-prod');
    assert.equal(firebaseConfig.projectId, firebaseProjectMetadata.projectId);
    assert.equal(firebaseProjectMetadata.supportEmail, 'admin@solarcell.au');
  });

  it('Firebase account status: enforces live account revocation, disabled status, ID matching, and fails closed on outage/malformed data', async () => {
    const liveEnv: Env = {
      DB: db,
      ENVIRONMENT: 'test',
      FIREBASE_PROJECT_ID: 'cabms-test',
      FIREBASE_API_KEY: 'test-firebase-api-key',
    };

    let lookupHandler: () => Response | Promise<Response> = () => Response.json({ users: [{ localId: G01_TEST_AUTH.superAdmin.uid, disabled: false }] });
    fixture.setLookup(() => lookupHandler());

    // 1. Disabled account rejected (401)
    lookupHandler = () => Response.json({ users: [{ localId: G01_TEST_AUTH.superAdmin.uid, disabled: true }] });
    const resDisabled = await worker.fetch(new Request('http://localhost/api/v1/auth/me', { headers: { Authorization: superAdminAuth } }), liveEnv);
    assert.equal(resDisabled.status, 401);

    // 2. Revoked session (auth_time < validSince) rejected (401)
    const futureSec = Math.floor(Date.now() / 1000) + 1000;
    lookupHandler = () => Response.json({ users: [{ localId: G01_TEST_AUTH.superAdmin.uid, disabled: false, validSince: String(futureSec) }] });
    const resRevoked = await worker.fetch(new Request('http://localhost/api/v1/auth/me', { headers: { Authorization: superAdminAuth } }), liveEnv);
    assert.equal(resRevoked.status, 401);

    // 3. Mismatched UID (localId !== token UID) rejected (401)
    lookupHandler = () => Response.json({ users: [{ localId: 'mismatched_external_uid', disabled: false }] });
    const resMismatch = await worker.fetch(new Request('http://localhost/api/v1/auth/me', { headers: { Authorization: superAdminAuth } }), liveEnv);
    assert.equal(resMismatch.status, 401);

    // 4. Provider outage (HTTP 500) fails closed with 503
    lookupHandler = () => new Response('Internal Server Error', { status: 500 });
    const resOutage = await worker.fetch(new Request('http://localhost/api/v1/auth/me', { headers: { Authorization: superAdminAuth } }), liveEnv);
    assert.equal(resOutage.status, 503);
    assert.equal(((await resOutage.json()) as { code: string }).code, 'SERVICE_UNAVAILABLE');

    // 5. Malformed validSince timestamp fails closed with 503
    lookupHandler = () => Response.json({ users: [{ localId: G01_TEST_AUTH.superAdmin.uid, disabled: false, validSince: 'invalid_non_numeric' }] });
    const resMalformed = await worker.fetch(new Request('http://localhost/api/v1/auth/me', { headers: { Authorization: superAdminAuth } }), liveEnv);
    assert.equal(resMalformed.status, 503);
    assert.equal(((await resMalformed.json()) as { code: string }).code, 'SERVICE_UNAVAILABLE');

    // 6. Active valid account succeeds (200)
    lookupHandler = () => Response.json({ users: [{ localId: G01_TEST_AUTH.superAdmin.uid, disabled: false, validSince: '100' }] });
    const resValid = await worker.fetch(new Request('http://localhost/api/v1/auth/me', { headers: { Authorization: superAdminAuth } }), liveEnv);
    assert.equal(resValid.status, 200);
  });
});
