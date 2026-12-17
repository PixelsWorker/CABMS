import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLocalD1Database } from '../backend/db/d1.ts';
import type { Env } from '../backend/types.ts';
import { calendarEventId, dispatchCalendarOutbox } from '../backend/modules/calendar/sync.ts';

const gmailSql = readFileSync(resolve('proposals/0033_google_gmail_transport.proposed.sql'), 'utf8');
const calendarSql = readFileSync(resolve('proposals/0034_google_calendar_outbox.proposed.sql'), 'utf8');

async function baseDb(withLegacyVisit = false) {
  const db = createLocalD1Database();
  await db.exec(`CREATE TABLE compliance_jobs(workspace_id TEXT NOT NULL,id TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(workspace_id,id));
    CREATE TABLE compliance_visit_events(workspace_id TEXT NOT NULL,visit_id TEXT NOT NULL,version INTEGER NOT NULL,job_id TEXT NOT NULL,
      technician_id TEXT NOT NULL,starts_at TEXT NOT NULL,duration_minutes INTEGER NOT NULL,status TEXT NOT NULL,
      PRIMARY KEY(workspace_id,visit_id,version),FOREIGN KEY(workspace_id,job_id) REFERENCES compliance_jobs(workspace_id,id));
    INSERT INTO compliance_jobs VALUES('solarcell','job-a','OPEN');
    INSERT INTO compliance_jobs VALUES('cctv','job-a','OPEN');
    ${withLegacyVisit ? "INSERT INTO compliance_visit_events VALUES('solarcell','legacy',1,'job-a','tech','2026-12-01T00:00:00.000Z',60,'SCHEDULED');" : ''}`);
  return db;
}

const providerEnv = (DB: ReturnType<typeof createLocalD1Database>) => ({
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
    if ((init?.method ?? 'GET') === 'GET') return remote.has(eventKey) ? Response.json(remote.get(eventKey)) : new Response('', { status: 404 });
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
