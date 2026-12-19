import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createLocalD1Database } from '../backend/db/d1.ts';
import type { Env } from '../backend/types.ts';
import { calendarEventId, dispatchCalendarOutbox } from '../backend/modules/calendar/sync.ts';

const gmailSql = readFileSync(resolve('proposals/0033_google_gmail_transport.proposed.sql'), 'utf8');
const calendarSql = readFileSync(resolve('proposals/0034_google_calendar_outbox.proposed.sql'), 'utf8');

async function baseDb(withLegacyVisit = false, db: Env['DB'] = createLocalD1Database()) {
  await db.exec(`CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL,id TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(workspace_id,id));
    CREATE TABLE compliance_visit_events(workspace_id TEXT NOT NULL,visit_id TEXT NOT NULL,version INTEGER NOT NULL,job_id TEXT NOT NULL,
      technician_id TEXT NOT NULL,starts_at TEXT NOT NULL,duration_minutes INTEGER NOT NULL,status TEXT NOT NULL,
      PRIMARY KEY(workspace_id,visit_id,version),FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id));
    INSERT INTO compliance_jobs VALUES('solarcell','job-a','OPEN');
    INSERT INTO compliance_jobs VALUES('cctv','job-a','OPEN');
    ${withLegacyVisit ? "INSERT INTO compliance_visit_events VALUES('solarcell','legacy',1,'job-a','tech','2026-12-01T00:00:00.000Z',60,'SCHEDULED');" : ''}`.replace(/\r?\n/g, ' '));
  return db;
}

const providerEnv = (DB: Env['DB']) => ({
  DB,
  CALENDAR_SYNC_ENABLED: 'true',
  GOOGLE_CALENDAR_LIVE_ENABLED: 'true',
  GOOGLE_CALENDAR_WRITES_ENABLED: 'true',
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-client',
  GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
  GOOGLE_OAUTH_REFRESH_TOKEN: 'fixture-refresh-token',
  GOOGLE_CALENDAR_OAUTH_SCOPE: 'https://www.googleapis.com/auth/calendar.events.owned',
  GOOGLE_CALENDAR_IDS_JSON: JSON.stringify({ solarcell: 'solarcell.synthetic.invalid', cctv: 'cctv.synthetic.invalid' }),
} as Env);

test('Calendar migration is additive on upgrade, queues visit/job changes, isolates workspaces, and rolls back atomically', async () => {
  const db = await baseDb(true);
  await db.exec(calendarSql);
  assert.equal(await db.prepare('SELECT count(*) FROM calendar_sync_outbox').first('count(*)'), 0, 'legacy visits are not silently backfilled');

  await db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','same-id',1,'job-a','tech','2026-12-01T00:00:00.000Z',60,'SCHEDULED')").run();
  await db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','same-id',2,'job-a','tech','2026-12-02T00:00:00.000Z',90,'SCHEDULED')").run();
  await db.prepare("INSERT INTO compliance_visit_events VALUES('cctv','same-id',1,'job-a','tech','2026-12-03T00:00:00.000Z',45,'SCHEDULED')").run();
  const rows = await db.prepare('SELECT workspace_id,visit_id,visit_version,action,state FROM calendar_sync_outbox ORDER BY workspace_id').all<Record<string, unknown>>();
  assert.deepEqual(rows.results.map(row => ({ ...row })), [
    { workspace_id: 'cctv', visit_id: 'same-id', visit_version: 1, action: 'UPSERT', state: 'QUEUED' },
    { workspace_id: 'solarcell', visit_id: 'same-id', visit_version: 2, action: 'UPSERT', state: 'QUEUED' },
  ]);

  await db.prepare("UPDATE compliance_jobs SET status='COMPLETED' WHERE workspace_id='solarcell' AND id='job-a'").run();
  assert.equal(await db.prepare("SELECT action FROM calendar_sync_outbox WHERE workspace_id='solarcell' AND visit_id='same-id'").first('action'), 'CANCEL');
  assert.equal(await db.prepare("SELECT action FROM calendar_sync_outbox WHERE workspace_id='cctv' AND visit_id='same-id'").first('action'), 'UPSERT');

  await db.exec("CREATE TRIGGER fixture_abort_outbox BEFORE INSERT ON calendar_sync_outbox WHEN NEW.visit_id='rollback' BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  await assert.rejects(() => db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','rollback',1,'job-a','tech','2026-12-01T00:00:00.000Z',60,'SCHEDULED')").run(), /fixture/);
  assert.equal(await db.prepare("SELECT count(*) FROM compliance_visit_events WHERE visit_id='rollback'").first('count(*)'), 0);
});

test('Calendar dispatch uses stable IDs, no guest/PII fields, and reconciles uncertain create before retry', async () => {
  const db = await baseDb();
  await db.exec(calendarSql);
  await db.exec(`CREATE TABLE workspace_provider_configs(workspace_id TEXT PRIMARY KEY,calendar_provider TEXT NOT NULL DEFAULT 'sandbox_local');
    INSERT INTO workspace_provider_configs(workspace_id,calendar_provider) VALUES('solarcell','google_calendar_sandbox');`);
  await db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','visit-x',1,'job-a','tech','2026-12-01T00:00:00.000Z',60,'SCHEDULED')").run();
  const env = providerEnv(db);
  const remote = new Map<string, Record<string, unknown>>();
  const urls: string[] = [];
  let loseCreateResponse = true;
  const transport: typeof fetch = async (input, init) => {
    const url = String(input); urls.push(url);
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture-access', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE });
    const eventKey = decodeURIComponent(url.split('/events/')[1] ?? '');
    if ((init?.method ?? 'GET') === 'GET') return remote.has(eventKey) ? Response.json({ ...remote.get(eventKey), etag: '"1"' }) : new Response('', { status: 404 });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      remote.set(String(body.id), body);
      if (loseCreateResponse) { loseCreateResponse = false; throw new Error('fixture response lost after provider accepted create'); }
      return Response.json(body);
    }
    if (init?.method === 'PATCH') {
      const prior = remote.get(eventKey)!;
      remote.set(eventKey, { ...prior, ...JSON.parse(String(init.body)) });
      return Response.json(remote.get(eventKey));
    }
    if (init?.method === 'DELETE') { remote.delete(eventKey); return new Response(null, { status: 204 }); }
    throw new Error(`unexpected fixture request: ${init?.method}`);
  };
  const stable = await calendarEventId('solarcell', 'visit-x');
  assert.equal(stable, await calendarEventId('solarcell', 'visit-x'));
  assert.notEqual(stable, await calendarEventId('cctv', 'visit-x'));

  const disabled = await dispatchCalendarOutbox({ ...env, GOOGLE_CALENDAR_WRITES_ENABLED: 'false' }, transport, () => 1_000);
  assert.deepEqual(disabled, { considered: 0, delivered: 0, uncertain: 0, failed: 0 });
  assert.equal(urls.length, 0, 'workspace opt-in cannot bypass disabled Worker environment gates');

  const first = await dispatchCalendarOutbox(env, transport, () => 1_000);
  assert.deepEqual(first, { considered: 1, delivered: 0, uncertain: 1, failed: 0 });
  assert.equal(await db.prepare("SELECT state FROM calendar_sync_outbox WHERE workspace_id='solarcell' AND visit_id='visit-x'").first('state'), 'UNCERTAIN');
  assert.equal(await db.prepare("SELECT outcome FROM calendar_sync_receipts WHERE visit_id='visit-x'").first('outcome'), 'UNCERTAIN');

  const second = await dispatchCalendarOutbox(env, transport, () => 5_000);
  assert.deepEqual(second, { considered: 1, delivered: 1, uncertain: 0, failed: 0 });
  assert.equal(urls.filter(url => url.endsWith('/events')).length, 1, 'the ambiguous create is not repeated');
  assert.ok(urls.some(url => url.endsWith(`/events/${stable}`)), 'retry reconciles by stable event ID');
  const event = remote.get(stable)!;
  assert.equal(event.summary, 'CABMS appointment');
  assert.equal(event.visibility, 'private');
  assert.deepEqual(Object.keys(event).sort(), ['end', 'id', 'start', 'summary', 'visibility']);
  assert.equal(await db.prepare("SELECT count(*) FROM calendar_sync_receipts WHERE visit_id='visit-x'").first('count(*)'), 2);
  const attempts = await db.prepare("SELECT visit_version,attempt,outcome FROM calendar_sync_receipts WHERE visit_id='visit-x' ORDER BY attempt").all<{visit_version:number;attempt:number;outcome:string}>();
  assert.deepEqual(attempts.results.map(({visit_version,attempt,outcome}) => ({visit_version,attempt,outcome})), [
    { visit_version: 1, attempt: 1, outcome: 'UNCERTAIN' },
    { visit_version: 1, attempt: 2, outcome: 'DELIVERED' },
  ]);
  assert.equal(await db.prepare("SELECT attempt_count FROM calendar_sync_outbox WHERE visit_id='visit-x'").first('attempt_count'), 2);
});

test('Calendar HTTP 429 is retryable with backoff and delivers on a later dispatch', async () => {
  const db = await baseDb();
  await db.exec(calendarSql);
  await db.exec(`CREATE TABLE workspace_provider_configs(workspace_id TEXT PRIMARY KEY,calendar_provider TEXT NOT NULL DEFAULT 'sandbox_local');
    INSERT INTO workspace_provider_configs(workspace_id,calendar_provider) VALUES('solarcell','google_calendar_sandbox');`);
  await db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','rate-limited',1,'job-a','tech','2026-12-01T00:00:00.000Z',60,'SCHEDULED')").run();
  let createAttempts = 0;
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture-access', scope: 'https://www.googleapis.com/auth/calendar.events.owned' });
    if ((init?.method ?? 'GET') === 'GET') return new Response('', { status: 404 });
    if (init?.method === 'POST' && url.endsWith('/events')) {
      createAttempts++;
      return createAttempts === 1
        ? Response.json({ error: { message: 'rate limited' } }, { status: 429, headers: { 'Retry-After': '1' } })
        : Response.json(JSON.parse(String(init.body)));
    }
    throw new Error(`unexpected provider request ${init?.method} ${url}`);
  };
  const env = providerEnv(db);
  const first = await dispatchCalendarOutbox(env, transport, () => 1_000);
  assert.deepEqual(first, { considered: 1, delivered: 0, uncertain: 1, failed: 0 });
  const queued = await db.prepare("SELECT state,available_at_ms FROM calendar_sync_outbox WHERE visit_id='rate-limited'").first<{state:string;available_at_ms:number}>();
  assert.equal(queued?.state, 'UNCERTAIN');
  assert.ok(Number(queued?.available_at_ms) > 1_000, 'a rate limit is delayed by the retry backoff');
  const retry = await dispatchCalendarOutbox(env, transport, () => 5_000);
  assert.deepEqual(retry, { considered: 1, delivered: 1, uncertain: 0, failed: 0 });
  assert.equal(createAttempts, 2);
});

test('Calendar holds ownership across stale age and reschedule until the older response resolves', async () => {
  const db = await baseDb();
  await db.exec(calendarSql);
  await db.exec(`CREATE TABLE workspace_provider_configs(workspace_id TEXT PRIMARY KEY,calendar_provider TEXT NOT NULL DEFAULT 'sandbox_local');
    INSERT INTO workspace_provider_configs(workspace_id,calendar_provider) VALUES('solarcell','google_calendar_sandbox');`);
  await db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','rescheduled',1,'job-a','tech','2026-12-01T00:00:00.000Z',60,'SCHEDULED')").run();
  const env = providerEnv(db);
  const remote = new Map<string, Record<string, unknown>>();
  const eventId = await calendarEventId('solarcell', 'rescheduled');
  remote.set(eventId, { id: eventId, summary: 'CABMS appointment', visibility: 'private', start: { dateTime: '2026-11-30T23:00:00.000Z', timeZone: 'Australia/Brisbane' }, end: { dateTime: '2026-12-01T00:00:00.000Z', timeZone: 'Australia/Brisbane' } });
  let releaseOld!: () => void;
  let oldStarted!: () => void;
  const oldStartedPromise = new Promise<void>(resolve => { oldStarted = resolve; });
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
  let oldPatch = true;
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture-access', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE });
    const eventKey = decodeURIComponent(url.split('/events/')[1] ?? '');
    if ((init?.method ?? 'GET') === 'GET') return remote.has(eventKey) ? Response.json({ ...remote.get(eventKey), etag: '"1"' }) : new Response('', { status: 404 });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      remote.set(String(body.id), body);
      return Response.json(body);
    }
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (oldPatch) {
        oldPatch = false;
        oldStarted();
        await oldGate;
      }
      assert.equal(new Headers(init.headers).get('If-Match'), '"1"');
      const updated = { ...remote.get(eventKey), ...body };
      remote.set(eventKey, updated);
      return Response.json(updated);
    }
    throw new Error(`unexpected fixture request: ${init?.method}`);
  };

  const oldDispatch = dispatchCalendarOutbox(env, transport, () => 1_000);
  await oldStartedPromise;
  const contended = await dispatchCalendarOutbox(env, transport, () => 900_000);
  assert.deepEqual(contended, { considered: 0, delivered: 0, uncertain: 0, failed: 0 }, 'a second dispatcher cannot claim an active row');
  await db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','rescheduled',2,'job-a','tech','2026-12-10T00:00:00.000Z',90,'SCHEDULED')").run();
  const latestDispatch = await dispatchCalendarOutbox(env, transport, () => 1_001);
  assert.deepEqual(latestDispatch, { considered: 0, delivered: 0, uncertain: 0, failed: 0 });
  releaseOld();
  const oldResult = await oldDispatch;
  assert.deepEqual(oldResult, { considered: 1, delivered: 1, uncertain: 0, failed: 0 }, 'the stale completion counts only its separately acquired latest-version claim');
  const event = [...remote.values()][0];
  assert.equal((event.start as { dateTime: string }).dateTime, '2026-12-10T00:00:00.000Z', 'the latest reschedule wins remotely');
  assert.equal((event.end as { dateTime: string }).dateTime, '2026-12-10T01:30:00.000Z');
});

test('Calendar failed reconciliation records a retryable receipt for the latest version', async () => {
  const db = await baseDb();
  await db.exec(calendarSql);
  await db.exec(`CREATE TABLE workspace_provider_configs(workspace_id TEXT PRIMARY KEY,calendar_provider TEXT NOT NULL DEFAULT 'sandbox_local');
    INSERT INTO workspace_provider_configs(workspace_id,calendar_provider) VALUES('solarcell','google_calendar_sandbox');`);
  await db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','reconcile-failure',1,'job-a','tech','2026-12-01T00:00:00.000Z',60,'SCHEDULED')").run();
  const env = providerEnv(db);
  const eventId = await calendarEventId('solarcell', 'reconcile-failure');
  let releaseOld!: () => void;
  let oldStarted!: () => void;
  const oldStartedPromise = new Promise<void>(resolve => { oldStarted = resolve; });
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
  let patchCount = 0;
  let remoteStart = '2026-11-30T23:00:00.000Z';
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture-access', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE });
    if ((init?.method ?? 'GET') === 'GET') return Response.json({ etag: patchCount ? '"2"' : '"1"', id: eventId, start: { dateTime: remoteStart, timeZone: 'Australia/Brisbane' } });
    if (init?.method === 'PATCH') {
      patchCount++;
      const body = JSON.parse(String(init.body)) as { start: { dateTime: string } };
      if (patchCount === 1) { oldStarted(); await oldGate; assert.equal(new Headers(init.headers).get('If-Match'), '"1"'); return new Response(null, { status: 412 }); }
      assert.equal(new Headers(init.headers).get('If-Match'), '"2"');
      assert.equal(body.start.dateTime, '2026-12-10T00:00:00.000Z');
      if (patchCount === 2) return Response.json({ error: { message: 'fixture reconciliation failure' } }, { status: 503 });
      remoteStart = body.start.dateTime;
      return Response.json({});
    }
    throw new Error(`unexpected fixture request: ${init?.method}`);
  };

  const oldDispatch = dispatchCalendarOutbox(env, transport, () => 1_000);
  await oldStartedPromise;
  await db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','reconcile-failure',2,'job-a','tech','2026-12-10T00:00:00.000Z',90,'SCHEDULED')").run();
  assert.deepEqual(await dispatchCalendarOutbox(env, transport, () => 1_001), { considered: 0, delivered: 0, uncertain: 0, failed: 0 });
  releaseOld();
  assert.deepEqual(await oldDispatch, { considered: 1, delivered: 0, uncertain: 1, failed: 0 });
  const latest = await db.prepare("SELECT visit_version,state,attempt_count,claim_token FROM calendar_sync_outbox WHERE visit_id='reconcile-failure'").first<{visit_version:number;state:string;attempt_count:number;claim_token:string|null}>();
  assert.equal(latest?.visit_version, 2);
  assert.equal(latest?.state, 'UNCERTAIN');
  assert.equal(latest?.attempt_count, 1);
  assert.equal(latest?.claim_token, null);
  const receipt = await db.prepare("SELECT visit_version,outcome,error_code FROM calendar_sync_receipts WHERE visit_id='reconcile-failure' ORDER BY visit_version DESC,attempt DESC LIMIT 1").first<{visit_version:number;outcome:string;error_code:string}>();
  assert.equal(receipt?.visit_version, 2);
  assert.equal(receipt?.outcome, 'UNCERTAIN');
  assert.equal(receipt?.error_code, 'PROVIDER_FAILED');
  const retry = await dispatchCalendarOutbox(env, transport, () => Number(latest?.attempt_count) * 10_000 + 10_000);
  assert.equal(retry.considered, 1, 'the latest version can be retried after backoff');
  assert.equal(retry.delivered, 1, 'retry successfully reconciles the latest appointment');
  assert.equal(remoteStart, '2026-12-10T00:00:00.000Z');
  assert.equal(await db.prepare("SELECT attempt_count FROM calendar_sync_outbox WHERE visit_id='reconcile-failure'").first('attempt_count'), 2);
  const receipts = await db.prepare("SELECT attempt,outcome FROM calendar_sync_receipts WHERE visit_id='reconcile-failure' AND visit_version=2 ORDER BY attempt").all<{attempt:number;outcome:string}>();
  assert.deepEqual(receipts.results.map(x => ({...x})), [{attempt:1,outcome:'UNCERTAIN'},{attempt:2,outcome:'DELIVERED'}]);
});

test('Calendar dispatch stays queued until the workspace explicitly selects Google Calendar sandbox', async () => {
  const db = await baseDb();
  await db.exec(calendarSql);
  await db.exec(`CREATE TABLE workspace_provider_configs(workspace_id TEXT PRIMARY KEY,calendar_provider TEXT NOT NULL DEFAULT 'sandbox_local');
    INSERT INTO workspace_provider_configs(workspace_id,calendar_provider) VALUES('solarcell','sandbox_local');`);
  await db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','sandbox-visit',1,'job-a','tech','2026-12-01T00:00:00.000Z',60,'SCHEDULED')").run();
  let calls = 0;
  const transport: typeof fetch = async () => { calls++; return Response.json({ access_token: 'fixture-token', scope: 'https://www.googleapis.com/auth/calendar.events.owned' }); };

  const result = await dispatchCalendarOutbox(providerEnv(db), transport, () => 1_000);
  assert.deepEqual(result, { considered: 0, delivered: 0, uncertain: 0, failed: 0 });
  assert.equal(calls, 0, 'sandbox_local must not reach the Calendar transport even if environment write gates are on');
  assert.equal(await db.prepare("SELECT state FROM calendar_sync_outbox WHERE workspace_id='solarcell' AND visit_id='sandbox-visit'").first('state'), 'QUEUED');
});

test('Calendar dispatch stays inert when disabled and migration proposal leaves Gmail attribution additive', async () => {
  const db = await baseDb();
  await db.exec(`CREATE TABLE email_deliveries(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,category TEXT NOT NULL,recipient_email TEXT NOT NULL,sender_name TEXT NOT NULL,sender_email TEXT NOT NULL,subject TEXT NOT NULL,body_text TEXT NOT NULL,transport_mode TEXT NOT NULL,status TEXT NOT NULL,last_attempt_at TEXT NOT NULL,request_id TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE email_delivery_audit_events(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,delivery_id TEXT NOT NULL,event_type TEXT NOT NULL,transport_mode TEXT NOT NULL,request_id TEXT NOT NULL,details_json TEXT NOT NULL,created_at TEXT NOT NULL);
    INSERT INTO email_deliveries VALUES('legacy','solarcell','GENERAL','fixture@example.invalid','Fixture','admin@solarcell.au','s','b','SANDBOX_SYNTHETIC','SENT','t','r','t','t');
    INSERT INTO email_delivery_audit_events VALUES('legacy-audit','solarcell','legacy','EMAIL_SENT','SANDBOX_SYNTHETIC','r','{}','t');`);
  await db.exec(gmailSql);
  assert.equal(await db.prepare("SELECT provider_name FROM email_deliveries WHERE id='legacy'").first('provider_name'), 'LEGACY');
  assert.equal(await db.prepare("SELECT provider_name FROM email_delivery_audit_events WHERE id='legacy-audit'").first('provider_name'), 'LEGACY');
  let calls = 0;
  const result = await dispatchCalendarOutbox({ DB: db } as Env, async () => { calls++; throw new Error('must not call'); });
  assert.deepEqual(result, { considered: 0, delivered: 0, uncertain: 0, failed: 0 });
  assert.equal(calls, 0);
});

async function intentFixture() {
  const db = await baseDb();
  await db.exec(calendarSql);
  await db.exec(`CREATE TABLE workspace_provider_configs(workspace_id TEXT PRIMARY KEY,calendar_provider TEXT NOT NULL);
    INSERT INTO workspace_provider_configs VALUES('solarcell','google_calendar_sandbox');`);
  const schedule = (v: number, start: string) => db.prepare(
    "INSERT INTO compliance_visit_events VALUES('solarcell','intent',?,'job-a','tech',?,60,'SCHEDULED')"
  ).bind(v, start).run();
  return { db, env: providerEnv(db), schedule };
}

test('Calendar derives the desired appointment from the highest durable visit version, not enqueue order', async () => {
  const { env, db, schedule } = await intentFixture();
  await schedule(2, '2026-12-10T00:00:00.000Z');
  await schedule(1, '2026-12-01T00:00:00.000Z');
  let start: string | undefined;
  const transport: typeof fetch = async (input, init) => {
    if (String(input).includes('oauth2.')) return Response.json({ access_token: 'fixture', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE });
    if (init?.method === 'GET') return new Response(null, { status: 404 });
    start = JSON.parse(String(init!.body)).start.dateTime;
    return Response.json({});
  };
  assert.equal((await dispatchCalendarOutbox(env, transport, () => 1_000)).delivered, 1);
  assert.equal(start, '2026-12-10T00:00:00.000Z');
  assert.equal(await db.prepare('SELECT visit_version FROM calendar_sync_receipts').first('visit_version'), 2);
});

test('Calendar rechecks the same-version job closure before sending a mutation, then conditionally deletes', async () => {
  const { env, db, schedule } = await intentFixture();
  await schedule(1, '2026-12-01T00:00:00.000Z');
  const writes: Array<[string, string | null]> = [];
  let close = true;
  const transport: typeof fetch = async (input, init) => {
    if (String(input).includes('oauth2.')) return Response.json({ access_token: 'fixture', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE });
    if (init?.method === 'GET') {
      if (close) { close = false; await db.prepare("UPDATE compliance_jobs SET status='COMPLETED'").run(); }
      return Response.json({ etag: '"observed"' });
    }
    writes.push([init!.method!, new Headers(init?.headers).get('If-Match')]);
    return new Response(null, { status: 204 });
  };
  assert.equal((await dispatchCalendarOutbox(env, transport, () => 1_000)).delivered, 1);
  assert.deepEqual(writes, [['DELETE', '"observed"']]);
  assert.deepEqual((await db.prepare('SELECT attempt,outcome FROM calendar_sync_receipts ORDER BY attempt').all<{ attempt: number; outcome: string }>()).results.map(r => [r.attempt, r.outcome]),
    [[1, 'UNCERTAIN'], [2, 'DELIVERED']]);
  assert.equal(await db.prepare('SELECT attempt_count FROM calendar_sync_outbox').first('attempt_count'), 2);
});

test('Calendar bounds repeated 412s, refetches the ETag for each write, and leaves a delayed retry', async () => {
  const { env, db, schedule } = await intentFixture();
  await schedule(1, '2026-12-01T00:00:00.000Z');
  let reads = 0;
  const tags: Array<string | null> = [];
  const transport: typeof fetch = async (input, init) => {
    if (String(input).includes('oauth2.')) return Response.json({ access_token: 'fixture', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE });
    if (init?.method === 'GET') return Response.json({ etag: '"' + (++reads) + '"' });
    tags.push(new Headers(init?.headers).get('If-Match'));
    return new Response(null, { status: 412 });
  };
  assert.deepEqual(await dispatchCalendarOutbox(env, transport, () => 1_000), { considered: 1, uncertain: 1, delivered: 0, failed: 0 });
  assert.deepEqual(tags, ['"1"', '"2"', '"3"', '"4"']);
  assert.deepEqual((await db.prepare('SELECT attempt,outcome FROM calendar_sync_receipts ORDER BY attempt').all<{ attempt: number; outcome: string }>()).results.map(r => [r.attempt, r.outcome]),
    tags.map((_, i) => [i + 1, 'UNCERTAIN']));
  assert.equal((await dispatchCalendarOutbox(env, transport, () => 1_001)).considered, 0);
});

test('Calendar failed reconciliation cannot finish or release a replacement claim', async () => {
  const { env, db, schedule } = await intentFixture();
  await schedule(1, '2026-12-01T00:00:00.000Z');
  let writes = 0;
  const transport: typeof fetch = async (input, init) => {
    if (String(input).includes('oauth2.')) return Response.json({ access_token: 'fixture', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE });
    if (init?.method === 'GET') return Response.json({ etag: '"event"' });
    if (++writes === 1) return new Response(null, { status: 412 });
    // Fault injection, not a legal acquire: another owner must still be left untouched.
    await db.prepare("UPDATE calendar_sync_outbox SET claim_token='replacement',attempt_count=3").run();
    await db.prepare(`INSERT INTO calendar_sync_receipts(workspace_id,visit_id,visit_version,attempt,outcome,provider_event_id,attempted_at_ms)
      SELECT workspace_id,visit_id,visit_version,attempt_count,'UNCERTAIN',provider_event_id,1000 FROM calendar_sync_outbox`).run();
    return new Response(null, { status: 503 });
  };
  assert.deepEqual(await dispatchCalendarOutbox(env, transport, () => 1_000), { considered: 1, delivered: 0, failed: 0, uncertain: 0 });
  assert.equal(await db.prepare("SELECT claim_token FROM calendar_sync_outbox WHERE state='CLAIMED' AND attempt_count=3").first('claim_token'), 'replacement');
  assert.equal(await db.prepare('SELECT attempt FROM calendar_sync_receipts WHERE completed_at_ms IS NULL').first('attempt'), 3);
});

test('Calendar conditional retry and guarded receipts run on a disposable workerd D1 binding', async t => {
  const req = createRequire(import.meta.url);
  const { Miniflare } = createRequire(req.resolve('wrangler'))('miniflare');
  const mf = new Miniflare({ workers: [{ config: { name: 'calendar-fixture', compatibilityDate: '2026-10-28',
    manifest: { mainModule: 'worker.mjs', modules: { 'worker.mjs': { type: 'esm', contents: 'export default {}' } } },
    env: { DB: { type: 'd1', id: crypto.randomUUID() } } } }] });
  t.after(() => mf.dispose());
  const db: Env['DB'] = await mf.getD1Database('DB');
  await baseDb(false, db);
  await db.exec(calendarSql.replace(/--.*$/gm, '').replace(/\r?\n/g, ' '));
  await db.exec("CREATE TABLE workspace_provider_configs(workspace_id TEXT PRIMARY KEY,calendar_provider TEXT); INSERT INTO workspace_provider_configs VALUES('solarcell','google_calendar_sandbox');");
  await db.prepare("INSERT INTO compliance_visit_events VALUES('solarcell','d1',1,'job-a','tech','2026-12-01T00:00:00.000Z',60,'SCHEDULED')").run();
  const env = providerEnv(db);
  const tags: Array<string | null> = [];
  const transport: typeof fetch = async (input, init) => {
    if (String(input).includes('oauth2.')) return Response.json({ access_token: 'fixture', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE });
    if (init?.method === 'GET') return Response.json({ etag: tags.length ? '"second"' : '"first"' });
    tags.push(new Headers(init?.headers).get('If-Match'));
    return new Response(null, { status: tags.length === 1 ? 412 : 204 });
  };
  assert.equal((await dispatchCalendarOutbox(env, transport, () => 1000)).delivered, 1);
  assert.deepEqual(tags, ['"first"', '"second"']);
  assert.equal(await db.prepare("SELECT attempt_count FROM calendar_sync_outbox WHERE state='DELIVERED' AND claim_token IS NULL").first('attempt_count'), 2);
  assert.deepEqual((await db.prepare('SELECT attempt,outcome FROM calendar_sync_receipts WHERE completed_at_ms IS NOT NULL ORDER BY attempt').all()).results,
    [{ attempt: 1, outcome: 'UNCERTAIN' }, { attempt: 2, outcome: 'DELIVERED' }]);
});

test('Calendar refuses unconditional mutations when the provider omits its ETag', async () => {
  const { env, schedule } = await intentFixture();
  await schedule(1, '2026-12-01T00:00:00.000Z');
  let writes = 0;
  const transport: typeof fetch = async (input, init) => {
    if (String(input).includes('oauth2.')) return Response.json({ access_token: 'fixture', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE });
    if (init?.method !== 'GET') writes++;
    return Response.json({});
  };
  assert.deepEqual(await dispatchCalendarOutbox(env, transport, () => 1000), { considered: 1, uncertain: 1, delivered: 0, failed: 0 });
  assert.equal(writes, 0);
});

for (const unit of ['receipt', 'outbox'] as const) {
  test(`Calendar refuses to report delivery if the ${unit} completion is suppressed`, async () => {
    const { db, env, schedule } = await intentFixture();
    await schedule(1, '2026-12-01T00:00:00.000Z');
    const target = unit === 'receipt' ? "calendar_sync_receipts WHEN NEW.outcome='DELIVERED'" :
      "calendar_sync_outbox WHEN NEW.state='DELIVERED'";
    await db.exec(`CREATE TRIGGER fixture_suppress BEFORE UPDATE ON ${target} BEGIN SELECT RAISE(IGNORE); END;`);
    const transport: typeof fetch = async (input, init) => String(input).includes('oauth2.') ?
      Response.json({ access_token: 'fixture', scope: env.GOOGLE_CALENDAR_OAUTH_SCOPE }) :
      init?.method === 'GET' ? new Response(null, { status: 404 }) : Response.json({});
    await assert.rejects(dispatchCalendarOutbox(env, transport, () => 1000), /CALENDAR_COMPLETION_INCONSISTENT/);
    assert.equal(await db.prepare('SELECT state FROM calendar_sync_outbox').first('state'), 'CLAIMED');
  });
}
