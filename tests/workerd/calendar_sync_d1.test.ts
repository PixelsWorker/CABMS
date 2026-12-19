import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createFirebaseFixture } from '../support/firebaseTokens.ts';
import { G01_MIGRATION_MANIFEST } from '../../backend/db/migrate.ts';
import { G01_TEST_AUTH } from '../support/g01SyntheticFixtures.ts';
import { calendarEventId, dispatchCalendarOutbox } from '../../backend/modules/calendar/sync.ts';
import type { Env } from '../../backend/types.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');
const gmailProposal = readFileSync('proposals/0033_google_gmail_transport.proposed.sql');
const calendarProposal = readFileSync('proposals/0034_google_calendar_outbox.proposed.sql');

test('proposed mail/calendar migrations and visit route run on disposable Wrangler workerd D1', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cabms-calendar-d1-'));
  const sqlDir = path.join(dir, 'migrations');
  mkdirSync(sqlDir);
  for (const [name] of G01_MIGRATION_MANIFEST) writeFileSync(path.join(sqlDir, name), readFileSync(path.resolve('migrations', name)));
  writeFileSync(path.join(sqlDir, '0033_google_gmail_transport.sql'), gmailProposal);
  writeFileSync(path.join(sqlDir, '0034_google_calendar_outbox.sql'), calendarProposal);
  const identity = await createFirebaseFixture();
  const runId = randomUUID();
  const setupSecret = randomUUID();
  const configPath = path.join(dir, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({
    name: 'cabms-calendar-sync-disposable', main: path.resolve('tests/support/worker.ts'),
    compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    vars: { ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test', TEST_PUBLIC_JWKS: JSON.stringify(identity.jwks()), TEST_RUN_ID: runId, TEST_SETUP_SECRET: setupSecret },
    d1_databases: [{ binding: 'DB', database_name: `cabms-calendar-${runId}`, database_id: `cabms-calendar-${runId}`, migrations_dir: sqlDir }],
  }));
  const harness = createTestHarness({ workers: [{ configPath }] });
  t.after(async () => {
    await harness.close();
    const resolved = realpathSync(dir);
    assert.equal(path.dirname(resolved), realpathSync(tmpdir()));
    assert.match(path.basename(resolved), /^cabms-calendar-d1-/);
    rmSync(resolved, { recursive: true, force: true });
  });
  await harness.listen();
  const worker = harness.getWorker('cabms-calendar-sync-disposable');
  await worker.applyD1Migrations('DB');
  const db = (await worker.getEnv()).DB;
  const setup = await worker.fetch('http://localhost/__g01_test/install-auth-fixtures', {
    method: 'POST', headers: { 'X-G01-Test-Setup-Secret': setupSecret },
  });
  assert.equal(setup.status, 200);

  const office = 'Bearer ' + await identity.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const base = 'http://localhost/api/v1/workspaces/solarcell';
  const customerId = randomUUID();
  const stamp = new Date().toISOString();
  await db.batch([
    db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
      VALUES(?,'solarcell',?,'Calendar Fixture Customer','Calendar Fixture Customer','calendar@example.invalid','','SYNCED',?,?)`)
      .bind(customerId, `SYNTHETIC-${customerId}`, stamp, stamp),
    db.prepare("INSERT INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at) VALUES(?,'solarcell','solarcell',?)").bind(customerId, stamp),
  ]);
  const created = await worker.fetch(base + '/compliance-jobs', {
    method: 'POST', headers: { Authorization: office, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ title: 'Calendar fixture job', job_type_id: 'jt-solar-service', expected_policy_id: 'pol-solar-service-v1',
      assignee_id: G01_TEST_AUTH.technician.userId, customer_name: 'Fixture Customer', site_address: '1 Fixture Street', billing_customer_id: customerId }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const { job_id: jobId } = await created.json() as { job_id: string };
  const visit = { visit_id: 'calendar-fixture-visit', job_id: jobId, version: 1, technician_id: G01_TEST_AUTH.technician.userId,
    starts_at: '2026-12-13T02:00:00.000Z', duration_minutes: 60, status: 'SCHEDULED', reason: '' };
  const visitKey = randomUUID();
  const saveVisit = (body: typeof visit, key = visitKey) => worker.fetch(base + '/visits', {
    method: 'POST', headers: { Authorization: office, 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body),
  });
  assert.equal((await saveVisit(visit)).status, 200);
  assert.equal(await db.prepare("SELECT count(*) FROM calendar_sync_outbox WHERE workspace_id='solarcell' AND visit_id=?").bind(visit.visit_id).first('count(*)'), 1);
  assert.equal((await saveVisit(visit)).status, 200);
  assert.equal(await db.prepare("SELECT visit_version FROM calendar_sync_outbox WHERE workspace_id='solarcell' AND visit_id=?").bind(visit.visit_id).first('visit_version'), 1);
  assert.equal((await worker.fetch('http://localhost/api/v1/workspaces/cctv/visits', { headers: { Authorization: office } })).status, 403);
  const googleReadUrl=base+'/visits?source=google&from=2026-12-13&to=2026-12-14';
  const googleDisabled=await worker.fetch(googleReadUrl,{headers:{Authorization:office}});
  assert.equal(googleDisabled.status,200);
  assert.deepEqual(await googleDisabled.json(),{status:'disabled',events:[]},'missing live provider configuration is a safe empty read-only state');
  const crossWorkspaceGoogle=await worker.fetch('http://localhost/api/v1/workspaces/cctv/visits?source=google&from=2026-12-13&to=2026-12-14',{headers:{Authorization:office}});
  assert.equal(crossWorkspaceGoogle.status,403,'an authenticated member cannot read another business calendar');

  await db.prepare("CREATE TRIGGER calendar_fixture_abort BEFORE INSERT ON calendar_sync_outbox WHEN NEW.visit_id='calendar-fixture-visit' BEGIN SELECT RAISE(ABORT,'fixture outbox failure'); END").run();
  const version2 = { ...visit, version: 2, starts_at: '2026-12-14T02:00:00.000Z' };
  assert.notEqual((await saveVisit(version2, randomUUID())).status, 200);
  assert.equal(await db.prepare("SELECT count(*) FROM compliance_visit_events WHERE workspace_id='solarcell' AND visit_id=? AND version=2").bind(visit.visit_id).first('count(*)'), 0, 'visit and outbox commit atomically');
  await db.prepare('DROP TRIGGER calendar_fixture_abort').run();

  const env = { DB: db, CALENDAR_SYNC_ENABLED: 'true', GOOGLE_CALENDAR_LIVE_ENABLED: 'true', GOOGLE_CALENDAR_WRITES_ENABLED: 'true',
    GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client', GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret', GOOGLE_OAUTH_REFRESH_TOKEN: 'synthetic-refresh',
    GOOGLE_CALENDAR_OAUTH_SCOPE: 'https://www.googleapis.com/auth/calendar.events.owned',
    GOOGLE_CALENDAR_IDS_JSON: JSON.stringify({ solarcell: 'solarcell.synthetic.invalid', cctv: 'cctv.synthetic.invalid', smart_home: 'smart-home.synthetic.invalid' }),
  } as Env;
  await db.prepare("UPDATE workspace_provider_configs SET calendar_provider='google_calendar_sandbox' WHERE workspace_id='solarcell'").run();
  const remote = new Map<string, Record<string, unknown>>();
  const remoteEtags = new Map<string, string>();
  const patchIfMatches: string[] = [];
  let rejectNextPatchWith412 = false;
  let loseCreate = true;
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-token', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE });
    const eventId = decodeURIComponent(url.split('/events/')[1] ?? '');
    if ((init?.method ?? 'GET') === 'GET') return remote.has(eventId)
      ? Response.json(remote.get(eventId), { headers: { ETag: remoteEtags.get(eventId)! } })
      : new Response('', { status: 404 });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      remote.set(String(body.id), body);
      remoteEtags.set(String(body.id), '"etag-create"');
      if (loseCreate) { loseCreate = false; throw new Error('synthetic lost response after create'); }
      return Response.json(body, { headers: { ETag: '"etag-create"' } });
    }
    if (init?.method === 'PATCH') {
      patchIfMatches.push(new Headers(init.headers).get('If-Match') ?? '');
      if (rejectNextPatchWith412) {
        rejectNextPatchWith412 = false;
        remoteEtags.set(eventId, '"etag-fresh-after-412"');
        const latest = { ...visit, version: 3, starts_at: '2026-12-15T02:00:00.000Z' };
        assert.equal((await saveVisit(latest, randomUUID())).status, 200, 'a concurrent route update becomes the latest CABMS appointment');
        return new Response('', { status: 412 });
      }
      remote.set(eventId, { ...remote.get(eventId), ...JSON.parse(String(init.body)) });
      remoteEtags.set(eventId, '"etag-updated"');
      return Response.json(remote.get(eventId), { headers: { ETag: '"etag-updated"' } });
    }
    if (init?.method === 'DELETE') { remote.delete(eventId); remoteEtags.delete(eventId); return new Response(null, { status: 204 }); }
    throw new Error('Unexpected synthetic calendar request');
  };
  assert.deepEqual(await dispatchCalendarOutbox(env, transport, () => 1_000), { considered: 1, delivered: 0, uncertain: 1, failed: 0 });
  assert.deepEqual(await dispatchCalendarOutbox(env, transport, () => 5_000), { considered: 1, delivered: 1, uncertain: 0, failed: 0 });
  const eventId = await calendarEventId('solarcell', visit.visit_id);
  assert.equal(remote.has(eventId), true);
  assert.equal(await db.prepare("SELECT count(*) FROM calendar_sync_receipts WHERE workspace_id='solarcell' AND visit_id=?").bind(visit.visit_id).first('count(*)'), 2);

  const updateV2 = { ...visit, version: 2, starts_at: '2026-12-14T02:00:00.000Z' };
  assert.equal((await saveVisit(updateV2, randomUUID())).status, 200);
  patchIfMatches.length = 0;
  rejectNextPatchWith412 = true;
  assert.deepEqual(await dispatchCalendarOutbox(env, transport, () => 6_000), { considered: 1, delivered: 1, uncertain: 0, failed: 0 });
  assert.deepEqual(patchIfMatches, ['"etag-updated"', '"etag-fresh-after-412"'], 'each UPDATE PATCH uses the ETag from its immediately preceding GET');
  assert.equal((remote.get(eventId)?.start as { dateTime: string }).dateTime, '2026-12-15T02:00:00.000Z', 'the latest routed appointment wins after the stale ETag response');
  const updateReceipts = await db.prepare(`SELECT visit_version,attempt,outcome,error_code FROM calendar_sync_receipts
    WHERE workspace_id='solarcell' AND visit_id=? AND visit_version IN (2,3) ORDER BY visit_version`).bind(visit.visit_id).all();
  assert.deepEqual(updateReceipts.results, [
    { visit_version: 2, attempt: 1, outcome: 'UNCERTAIN', error_code: 'SUPERSEDED' },
    { visit_version: 3, attempt: 1, outcome: 'DELIVERED', error_code: null },
  ]);
  const updatedOutbox = await db.prepare("SELECT visit_version,attempt_count,state,last_error_code FROM calendar_sync_outbox WHERE workspace_id='solarcell' AND visit_id=?").bind(visit.visit_id).first();
  assert.equal(updatedOutbox?.visit_version, 3);
  assert.equal(updatedOutbox?.attempt_count, 1);
  assert.equal(updatedOutbox?.state, 'DELIVERED');
  assert.equal(updatedOutbox?.last_error_code, null);

  const cancelled = await worker.fetch(base + `/compliance-jobs/${jobId}?operation=CANCEL`, {
    method: 'POST', headers: { Authorization: office, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), 'If-Match': '"1"' }, body: '{}',
  });
  assert.equal(cancelled.status, 200, await cancelled.clone().text());
  assert.equal(await db.prepare("SELECT action FROM calendar_sync_outbox WHERE workspace_id='solarcell' AND visit_id=?").bind(visit.visit_id).first('action'), 'CANCEL');
  assert.deepEqual(await dispatchCalendarOutbox(env, transport, () => 8_000), { considered: 1, delivered: 1, uncertain: 0, failed: 0 });
  assert.equal(remote.has(eventId), false, 'job cancellation is reconciled as provider event deletion');
});
