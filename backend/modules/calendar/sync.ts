import type { Env } from '../../types.ts';
import { CalendarProviderError, calendarProviderEnabled, googleCalendarRequest, resolveWorkspaceCalendarId } from './googleCalendarAdapter.ts';

const BRISBANE = 'Australia/Brisbane';
const STALE_CLAIM_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

type OutboxRow = {
  workspace_id: string;
  visit_id: string;
  visit_version: number;
  action: 'UPSERT' | 'CANCEL';
  state: string;
  attempt_count: number;
  provider_event_id: string | null;
  starts_at: string;
  duration_minutes: number;
};

export type CalendarSyncSummary = { considered: number; delivered: number; uncertain: number; failed: number };

function base32hex(bytes: Uint8Array): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuv';
  let bits = 0;
  let value = 0;
  let result = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) result += alphabet[(value << (5 - bits)) & 31];
  return result;
}

/** Stable, opaque Google event ID for a workspace visit; contains no visit/customer data. */
export async function calendarEventId(workspaceId: string, visitId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${workspaceId}\u001f${visitId}`));
  return `cabms${base32hex(new Uint8Array(digest).slice(0, 20))}`;
}

function eventPayload(row: OutboxRow) {
  const start = Date.parse(row.starts_at);
  if (!Number.isFinite(start) || !Number.isInteger(row.duration_minutes) || row.duration_minutes < 1 || row.duration_minutes > 1440) {
    throw new Error('INVALID_EVENT_TIME');
  }
  return {
    id: row.provider_event_id,
    summary: 'CABMS appointment',
    visibility: 'private',
    start: { dateTime: new Date(start).toISOString(), timeZone: BRISBANE },
    end: { dateTime: new Date(start + row.duration_minutes * 60_000).toISOString(), timeZone: BRISBANE },
  };
}

async function synchronizeOne(env: Env, row: OutboxRow, transport: typeof fetch): Promise<void> {
  const eventId = row.provider_event_id ?? await calendarEventId(row.workspace_id, row.visit_id);
  const eventPath = `events/${encodeURIComponent(eventId)}`;
  if (row.action === 'CANCEL') {
    const deleted = await googleCalendarRequest(env, row.workspace_id, eventPath, { method: 'DELETE' }, transport);
    if (deleted.status !== 404 && !deleted.ok) throw new CalendarProviderError('PROVIDER_FAILED', deleted.status);
    return;
  }
  const existing = await googleCalendarRequest(env, row.workspace_id, eventPath, { method: 'GET' }, transport);
  if (existing.status === 404) {
    const payload = eventPayload({ ...row, provider_event_id: eventId });
    const created = await googleCalendarRequest(env, row.workspace_id, 'events', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }, transport);
    if (created.status === 409) {
      // Another attempt may have crossed the network boundary; the next run reconciles by this stable ID.
      throw new Error('CALENDAR_CREATE_CONFLICT');
    }
    return;
  }
  if (!existing.ok) throw new CalendarProviderError('PROVIDER_FAILED', existing.status);
  const payload = eventPayload({ ...row, provider_event_id: eventId });
  delete (payload as { id?: string }).id;
  const updated = await googleCalendarRequest(env, row.workspace_id, eventPath, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }, transport);
  if (!updated.ok) throw new CalendarProviderError('PROVIDER_FAILED', updated.status);
}

/** Process only durable outbox rows. Every external operation reconciles by a stable event ID. */
export async function dispatchCalendarOutbox(
  env: Env,
  transport: typeof fetch = fetch,
  clock = Date.now,
  limit = 25,
): Promise<CalendarSyncSummary> {
  const summary: CalendarSyncSummary = { considered: 0, delivered: 0, uncertain: 0, failed: 0 };
  if (!calendarProviderEnabled(env) || env.GOOGLE_CALENDAR_WRITES_ENABLED !== 'true' ||
      !env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET || !env.GOOGLE_OAUTH_REFRESH_TOKEN ||
      !env.GOOGLE_CALENDAR_OAUTH_SCOPE || !env.GOOGLE_CALENDAR_IDS_JSON) return summary;

  // Environment gates alone are not sufficient: each workspace must explicitly
  // opt into the Google Calendar provider. Missing settings schema fails closed.
  const providerTable = await env.DB.prepare(`SELECT 1 AS present FROM sqlite_master
    WHERE type='table' AND name='workspace_provider_configs' LIMIT 1`).first<number>('present');
  if (!providerTable) return summary;
  const providerOptIn = `EXISTS (SELECT 1 FROM workspace_provider_configs p
    WHERE p.workspace_id=o.workspace_id AND p.calendar_provider='google_calendar_sandbox')`;
  const enabledProvider = await env.DB.prepare(`SELECT 1 FROM workspace_provider_configs
    WHERE calendar_provider='google_calendar_sandbox' LIMIT 1`).first<number>();
  if (!enabledProvider) return summary;
  const now = clock();

  // A terminated Worker may have crossed the provider boundary; release stale claims as UNCERTAIN.
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO calendar_sync_receipts
      (workspace_id,visit_id,visit_version,attempt,outcome,provider_event_id,error_code,attempted_at_ms,completed_at_ms)
      SELECT workspace_id,visit_id,visit_version,attempt_count,'UNCERTAIN',provider_event_id,'WORKER_INTERRUPTED',updated_at_ms,?
      FROM calendar_sync_outbox o WHERE state='CLAIMED' AND updated_at_ms<=? AND provider_event_id IS NOT NULL
        AND ${providerOptIn}`)
      .bind(now, now - STALE_CLAIM_MS),
    env.DB.prepare(`UPDATE calendar_sync_outbox AS o SET state='UNCERTAIN',claim_token=NULL,available_at_ms=?,updated_at_ms=?
      WHERE state='CLAIMED' AND updated_at_ms<=? AND ${providerOptIn}`).bind(now, now, now - STALE_CLAIM_MS),
  ]);
  const due = await env.DB.prepare(`SELECT o.workspace_id,o.visit_id,o.visit_version,o.action,o.state,o.attempt_count,o.provider_event_id,
      v.starts_at,v.duration_minutes
    FROM calendar_sync_outbox o JOIN compliance_visit_events v
      ON v.workspace_id=o.workspace_id AND v.visit_id=o.visit_id AND v.version=o.visit_version
    WHERE o.state IN ('QUEUED','UNCERTAIN') AND o.available_at_ms<=? AND ${providerOptIn}
    ORDER BY o.available_at_ms,o.workspace_id,o.visit_id LIMIT ?`).bind(now, Math.max(1, Math.min(100, limit))).all<OutboxRow>();

  for (const row of due.results) {
    summary.considered++;
    const token = crypto.randomUUID();
    let eventId = row.provider_event_id;
    try {
      // Validate workspace routing before obtaining OAuth credentials.
      resolveWorkspaceCalendarId(env, row.workspace_id);
      eventId ??= await calendarEventId(row.workspace_id, row.visit_id);
      const claim = await env.DB.prepare(`UPDATE calendar_sync_outbox SET state='CLAIMED',claim_token=?,provider_event_id=?,
        attempt_count=attempt_count+1,updated_at_ms=? WHERE workspace_id=? AND visit_id=? AND visit_version=?
        AND state IN ('QUEUED','UNCERTAIN') AND available_at_ms<=?`)
        .bind(token, eventId, now, row.workspace_id, row.visit_id, row.visit_version, now).run();
      if (!claim.meta.changes) continue;
      await synchronizeOne(env, { ...row, provider_event_id: eventId }, transport);
      const finished = clock();
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO calendar_sync_receipts(workspace_id,visit_id,visit_version,attempt,outcome,provider_event_id,error_code,attempted_at_ms,completed_at_ms)
          SELECT workspace_id,visit_id,visit_version,attempt_count,'DELIVERED',provider_event_id,NULL,?,? FROM calendar_sync_outbox
          WHERE workspace_id=? AND visit_id=? AND claim_token=?`)
          .bind(now, finished, row.workspace_id, row.visit_id, token),
        env.DB.prepare(`UPDATE calendar_sync_outbox SET state='DELIVERED',claim_token=NULL,last_error_code=NULL,updated_at_ms=?
          WHERE workspace_id=? AND visit_id=? AND claim_token=?`).bind(finished, row.workspace_id, row.visit_id, token),
      ]);
      summary.delivered++;
    } catch (error) {
      const finished = clock();
      const code = error instanceof CalendarProviderError ? error.code :
        error instanceof Error && error.message === 'INVALID_EVENT_TIME' ? 'INVALID_EVENT_TIME' : 'PROVIDER_UNCERTAIN';
      const permanent = code === 'INVALID_EVENT_TIME' || (error instanceof CalendarProviderError &&
        error.code === 'PROVIDER_FAILED' && error.providerStatus !== undefined && error.providerStatus >= 400 && error.providerStatus < 500 && error.providerStatus !== 409 && error.providerStatus !== 429);
      const attempt = row.attempt_count + 1;
      const nextState = permanent ? 'FAILED' : 'UNCERTAIN';
      const backoff = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(attempt, 12));
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO calendar_sync_receipts(workspace_id,visit_id,visit_version,attempt,outcome,provider_event_id,error_code,attempted_at_ms,completed_at_ms)
          SELECT workspace_id,visit_id,visit_version,attempt_count,?,provider_event_id,?,?,? FROM calendar_sync_outbox
          WHERE workspace_id=? AND visit_id=? AND claim_token=?`)
          .bind(nextState, code, now, finished, row.workspace_id, row.visit_id, token),
        env.DB.prepare(`UPDATE calendar_sync_outbox SET state=?,claim_token=NULL,last_error_code=?,available_at_ms=?,updated_at_ms=?
          WHERE workspace_id=? AND visit_id=? AND claim_token=?`)
          .bind(nextState, code, finished + backoff, finished, row.workspace_id, row.visit_id, token),
      ]);
      if (permanent) summary.failed++; else summary.uncertain++;
    }
  }
  return summary;
}
