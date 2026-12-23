import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { runLocalMigrations } from '../backend/db/migrate.ts';
import { createWorker } from '../backend/index.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { handleCalendarConfig } from '../backend/workers/routes/visits.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from './support/g01SyntheticFixtures.ts';

const auth = { userId: 'user-1', providerSubjectId: 'uid-1', providerId: 'firebase', email: 'user@example.invalid' };
type FixtureOptions = { authenticated?: boolean; role?: string | null; provider?: string | null; providerStorageFails?: boolean };

function fixture(options: FixtureOptions = {}) {
  const boundQueries: Array<{ sql: string; values: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      let values: unknown[] = [];
      return {
        bind(...params: unknown[]) { values = params; boundQueries.push({ sql, values }); return this; },
        async first() {
          if (sql.includes('FROM workspace_memberships wm')) {
            const [workspaceId, userId, providerSubjectId] = values;
            return workspaceId === 'solarcell' && userId === auth.userId && providerSubjectId === auth.providerSubjectId && options.role
              ? { role: options.role } : null;
          }
          if (sql.includes('workspace_provider_configs')) {
            if (options.providerStorageFails) throw new Error('storage unavailable');
            return values[0] === 'solarcell' && options.provider ? { calendar_provider: options.provider } : null;
          }
          throw new Error(`unexpected query: ${sql}`);
        },
      };
    },
  };
  const authentication = { authenticateRequest: async () => options.authenticated === false ? null : auth } as never;
  const env = {
    DB: db,
    CALENDAR_SYNC_ENABLED: 'true',
    GOOGLE_CALENDAR_LIVE_ENABLED: 'false',
    GOOGLE_CALENDAR_WRITES_ENABLED: 'true',
    GOOGLE_CALENDAR_IDS_JSON: JSON.stringify({ solarcell: 'solarcell-calendar.synthetic.invalid' }),
  } as never;
  return { db, authentication, env, boundQueries };
}

async function call(workspace = 'solarcell', options: FixtureOptions = {}, method = 'GET') {
  const { env, authentication } = fixture(options);
  return handleCalendarConfig(new Request(`https://cabms.invalid/api/v1/workspaces/${workspace}/calendar-config`, { method }), env, workspace, 'req_test', authentication);
}

test('calendar config exposes independent mapping, provider, and global flags for authorized complete-calendar roles', async () => {
  for (const role of ['super_admin', 'owner_admin', 'office_staff']) {
    const response = await call('solarcell', { role, provider: 'google_calendar_sandbox' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      calendarId: 'solarcell-calendar.synthetic.invalid',
      calendarUrl: 'https://calendar.google.com/calendar/u/0/r?src=solarcell-calendar.synthetic.invalid',
      embedUrl: 'https://calendar.google.com/calendar/embed?src=solarcell-calendar.synthetic.invalid&ctz=Australia%2FBrisbane',
      mapped: true, provider: 'google_calendar_sandbox', enabled: false, syncEnabled: true, liveEnabled: false, writesEnabled: true,
    });
  }
});

test('calendar config does not report local when provider storage is absent or unavailable', async () => {
  for (const options of [{ role: 'office_staff' }, { role: 'office_staff', providerStorageFails: true }]) {
    const response = await call('solarcell', options);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      calendarId: 'solarcell-calendar.synthetic.invalid',
      calendarUrl: 'https://calendar.google.com/calendar/u/0/r?src=solarcell-calendar.synthetic.invalid',
      embedUrl: 'https://calendar.google.com/calendar/embed?src=solarcell-calendar.synthetic.invalid&ctz=Australia%2FBrisbane',
      mapped: true, provider: null, enabled: false, syncEnabled: true, liveEnabled: false, writesEnabled: true,
    });
  }
});

test('calendar config rejects unauthenticated, nonmember, cross-business, technician, and invalid workspace requests', async () => {
  assert.equal((await call('solarcell', { authenticated: false })).status, 401);
  assert.equal((await call('solarcell', { role: null })).status, 403);
  const crossBusiness = fixture({ role: 'office_staff' });
  const crossBusinessResponse = await handleCalendarConfig(new Request('https://cabms.invalid/config'), crossBusiness.env, 'cctv', 'req_test', crossBusiness.authentication);
  assert.equal(crossBusinessResponse.status, 403, 'user with solarcell membership cannot access cctv');
  assert.deepEqual(crossBusiness.boundQueries[0].values, ['cctv', auth.userId, auth.providerSubjectId]);
  assert.equal((await call('solarcell', { role: 'technician' })).status, 403);
  assert.equal((await call('unknown_workspace', { role: 'office_staff' })).status, 403);
});

test('calendar config binds membership to requested workspace and authenticated identity', async () => {
  const current = fixture({ role: 'office_staff', provider: 'google_calendar_sandbox' });
  const response = await handleCalendarConfig(new Request('https://cabms.invalid/config'), current.env, 'solarcell', 'req_test', current.authentication);
  assert.equal(response.status, 200);
  assert.deepEqual(current.boundQueries[0].values, ['solarcell', auth.userId, auth.providerSubjectId]);
  assert.deepEqual(current.boundQueries[1].values, ['solarcell']);
});

test('calendar config is GET-only', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal((await call('solarcell', { role: 'office_staff' }, method)).status, 405);
});

test('calendar config omits calendar identifiers when mapping is invalid', async () => {
  const { env, authentication } = fixture({ role: 'office_staff', provider: 'sandbox_local' });
  (env as { GOOGLE_CALENDAR_IDS_JSON: string }).GOOGLE_CALENDAR_IDS_JSON = '{invalid';
  const response = await handleCalendarConfig(new Request('https://cabms.invalid/config'), env, 'solarcell', 'req_test', authentication);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    calendarId: null, calendarUrl: null, embedUrl: null, mapped: false, provider: 'sandbox_local',
    enabled: false, syncEnabled: true, liveEnabled: false, writesEnabled: true,
  });
});

test('registered Worker route uses real local auth, membership, role boundaries and safe response headers', async t => {
  const db = createLocalD1Database() as LocalD1Database;
  t.after(() => db.getSqliteHandle().close());
  await runLocalMigrations(db, { disposableTest: true });
  await installG01TestAuthFixtures(db);
  const firebase = await createFirebaseFixture();
  const worker = createWorker(createAuthenticationService(firebase.transport));
  const env = {
    DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test',
    CALENDAR_SYNC_ENABLED: 'true', GOOGLE_CALENDAR_LIVE_ENABLED: 'false', GOOGLE_CALENDAR_WRITES_ENABLED: 'false',
    GOOGLE_CALENDAR_IDS_JSON: JSON.stringify({ solarcell: 'solarcell-calendar.synthetic.invalid' }),
  };
  const tokenFor = (identity: typeof G01_TEST_AUTH[keyof typeof G01_TEST_AUTH]) => firebase.token(identity.uid, identity.email);
  const request = async (workspace: string, method: string, token?: string) => worker.fetch(new Request(
    `http://local/api/v1/workspaces/${workspace}/calendar-config`,
    { method, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) },
  ), env);
  const superAdminToken = await tokenFor(G01_TEST_AUTH.superAdmin);
  const ownerToken = await tokenFor(G01_TEST_AUTH.ownerAdmin);
  const staffToken = await tokenFor(G01_TEST_AUTH.officeStaff);
  const technicianToken = await tokenFor(G01_TEST_AUTH.technician);

  for (const token of [superAdminToken, ownerToken, staffToken]) {
    const response = await request('solarcell', 'GET', token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.has('X-Request-Id'), true);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.mapped, true);
    assert.equal(body.calendarId, 'solarcell-calendar.synthetic.invalid');
    assert.equal(body.provider, 'sandbox_local');
    assert.deepEqual(Object.keys(body).sort(), ['calendarId', 'calendarUrl', 'embedUrl', 'enabled', 'liveEnabled', 'mapped', 'provider', 'syncEnabled', 'writesEnabled'].sort());
    assert.equal(JSON.stringify(body).includes('secret'), false);
    assert.equal(JSON.stringify(body).includes('refresh_token'), false);
  }
  assert.equal((await request('solarcell', 'GET')).status, 401);
  assert.equal((await request('solarcell', 'GET', 'invalid-token')).status, 401);
  assert.equal((await request('solarcell', 'GET', technicianToken)).status, 403);
  assert.equal((await request('cctv', 'GET', ownerToken)).status, 403, 'owner membership is only solarcell');
  assert.equal((await request('invalid-workspace', 'GET', ownerToken)).status, 403);
  assert.equal((await request('solarcell', 'POST', staffToken)).status, 405);

  env.GOOGLE_CALENDAR_IDS_JSON = JSON.stringify({ cctv: 'cctv-calendar.synthetic.invalid' });
  const missingMapping = await request('solarcell', 'GET', staffToken);
  assert.equal(missingMapping.status, 200);
  const missingMappingBody = await missingMapping.json() as { mapped: boolean; calendarId: unknown; calendarUrl: unknown; embedUrl: unknown };
  assert.deepEqual(missingMappingBody, { mapped: false, calendarId: null, calendarUrl: null, embedUrl: null,
    enabled: false, provider: 'sandbox_local', syncEnabled: true, liveEnabled: false, writesEnabled: false });

  const providerCalls: string[] = [];
  const scope = 'https://www.googleapis.com/auth/calendar.events.owned';
  let providerMode: 'ok' | 'oauth_invalid' | 'scope_rejected' | 'provider_403' = 'ok';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    providerCalls.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`);
    if (url === 'https://oauth2.googleapis.com/token') {
      if (providerMode === 'oauth_invalid') return Response.json({ scope }, { status: 200 });
      if (providerMode === 'scope_rejected') return Response.json({ access_token: 'synthetic-access-token', scope: 'https://www.googleapis.com/auth/calendar.readonly' });
      return Response.json({ access_token: 'synthetic-access-token', scope });
    }
    if (providerMode === 'provider_403') return Response.json({ error: 'private provider response body must not escape' }, { status: 403 });
    return Response.json({ items: [{
      id: 'synthetic-event', summary: 'Calendar display fixture',
      start: { date: '2026-12-01' }, end: { date: '2026-12-02' },
    }] });
  });
  const readEnv = {
    ...env, CALENDAR_SYNC_ENABLED: 'false', GOOGLE_CALENDAR_LIVE_ENABLED: 'true',
    GOOGLE_CALENDAR_IDS_JSON: JSON.stringify({
      solarcell: 'solarcell-calendar.synthetic.invalid', cctv: 'cctv-calendar.synthetic.invalid',
    }),
    GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client', GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
    GOOGLE_OAUTH_REFRESH_TOKEN: 'synthetic-refresh', GOOGLE_CALENDAR_OAUTH_SCOPE: scope,
  };
  const display = (workspace: string, token: string) => worker.fetch(new Request(
    `http://local/api/v1/workspaces/${workspace}/visits?source=google&from=2026-12-01&to=2026-12-02`,
    { headers: { Authorization: `Bearer ${token}` } },
  ), readEnv);
  assert.equal((await display('cctv', staffToken)).status, 403);
  assert.equal((await display('solarcell', technicianToken)).status, 403);
  assert.deepEqual(providerCalls, []);
  const calendar = await display('solarcell', staffToken);
  assert.equal(calendar.status, 200);
  assert.deepEqual(await calendar.json(), { status: 'available', events: [{
    id: 'google-0', title: 'Calendar display fixture', all_day: true,
    start_date: '2026-12-01', end_date: '2026-12-02',
  }] });
  assert.deepEqual(providerCalls, [
    'POST https://oauth2.googleapis.com/token',
    'GET https://www.googleapis.com/calendar/v3/calendars/solarcell-calendar.synthetic.invalid/events',
  ]);

  const warningLogs: string[] = [];
  t.mock.method(console, 'warn', (message?: unknown) => { warningLogs.push(String(message)); });
  for (const [mode, expected] of [
    ['oauth_invalid', { status: 'error', events: [], error_code: 'OAUTH_FAILED', failure_kind: 'invalid_response', provider_status: 200 }],
    ['scope_rejected', { status: 'error', events: [], error_code: 'OAUTH_FAILED', failure_kind: 'permission', provider_status: 200 }],
    ['provider_403', { status: 'error', events: [], error_code: 'PROVIDER_FAILED', failure_kind: 'provider_response', provider_status: 403 }],
  ] as const) {
    providerMode = mode;
    const diagnosticResponse = await display('solarcell', staffToken);
    assert.equal(diagnosticResponse.status, 200);
    const body = await diagnosticResponse.json();
    assert.deepEqual(body, expected);
    assert.equal(JSON.stringify(body).includes('private provider response body'), false);
  }
  assert.equal(warningLogs.length, 3);
  for (const line of warningLogs) {
    assert.match(line, /CALENDAR_LIVE_READ_FAILED/);
    assert.equal(line.includes('synthetic-secret'), false);
    assert.equal(line.includes('synthetic-refresh'), false);
    assert.equal(line.includes('private provider response body'), false);
  }
  providerMode = 'ok';
  const originalPrepare = readEnv.DB.prepare.bind(readEnv.DB);
  readEnv.DB.prepare = ((sql: string) => {
    if (sql.includes('SELECT DISTINCT v.visit_id')) throw new Error('private database diagnostic must not escape');
    return originalPrepare(sql);
  }) as typeof readEnv.DB.prepare;
  const internalFailure = await display('solarcell', staffToken);
  assert.deepEqual(await internalFailure.json(), { status: 'error', events: [], error_code: 'INTERNAL_ERROR', failure_kind: null, provider_status: null });
  assert.equal(warningLogs.length, 4);
  assert.equal(warningLogs[3].includes('private database diagnostic'), false);

});
